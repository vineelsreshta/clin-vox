// ClinVox: app shell. Views: home → capture (speak) → review (check, voice commands) → prescription.
import { parseTranscript, parseCommand, mergeRecords, normalizeText, findMedicationMentions, parseMedAttributes, parseWake, parseWakeAlternatives, wakeHint, heardWakeWord, stripEndPhrase } from './parser.js';
import {
  validateRecord, buildReadBack, buildRxText, sanitizeRecord, applyUnitAssumptions, applyRecordPatch, shiftFieldPaths,
  FREQUENCIES, UNITS, formatDose, formatFrequency, formatDuration, formatDays, formatDate, addDays,
  emptyRecord, patientHistory, normalizePhone, pruneAcknowledgements, shiftAcknowledgements,
  formatAge, brandOf, useOf, recordAllergies,
} from './clinical.js';
import { noteWords, complaintsFrom, adviceWords } from './parser.js';
import {
  Listener, speak as speakNow, stopSpeaking, isSpeaking, recognitionsLive, recognitionSupported, synthesisSupported,
  speechErrorMessage, onDeviceStatus, installOnDevice, voiceStatus, speakSequence, chime, setServerRecognition, serverListening,
} from './speech.js';
import { serverRecognition } from './server-listen.js';
import { queueEvents, announcementQueue, LANG_NAMES, shortLang } from './announce.js';
import { patientInstructions, listenUrl, PATIENT_LANGS as CARD_LANGS } from './patient-voice.js';
import { qrSvg } from './qr.js';
import { toFhirBundle } from './fhir.js';
import { loadSettings, saveSettings, loadDraft, saveDraft } from './store.js';
import {
  fetchClinic, createAppointment, updateAppointment, saveVisit, clearAll, migrateLocalVisits,
  useLocalStore, storeMode, setPin, PinRequired, transcribeAudio,
} from './clinicApi.js';
import { WavRecorder } from './recorder.js';
import { summarizeDay, visitsToCsv } from './report.js';
import { checkDispense } from './dispense.js';
import {
  PATIENT_LANGS, patientLangFor, explainLines, teachBackQuestion, checkTeachBack, teachBackReply, closingLine,
  teachBackRecord, teachBackSummary,
} from './patient.js';

const LANGS = [
  { code: 'en-IN', label: 'English (India)' },
  { code: 'hi-IN', label: 'Hindi + English' },
  { code: 'te-IN', label: 'Telugu + English' },
];

const SAMPLES = [
  { label: 'English', lang: 'en-IN', text: 'Patient Rajesh, 42, fever and dry cough for three days; prescribe Azithromycin 500 mg once daily for five days, Paracetamol 650 mg SOS, review in four days.' },
  { label: 'Hindi + English', lang: 'hi-IN', text: 'Sunita, 35 saal, do din se pet dard aur ulti; Ondansetron 4 mg BD for two days, ORS after every episode, follow up in two days.' },
  { label: 'Telugu + English', lang: 'te-IN', text: 'Lakshmi garu, 58, sugar levels ekkuva ga unnayi, BP normal; Metformin 500 mg twice daily after food continue cheyyandi, review in two weeks.' },
  { label: 'Missing duration', lang: 'en-IN', text: 'Patient Kiran, 27, sore throat for two days; Amoxicillin 500 three times a day, warm salt water gargles.' },
  { label: 'Self-correction', lang: 'en-IN', text: 'Patient Ravi, 30, headache since yesterday; Paracetamol 500, no, make it 650 mg SOS, review in three days.' },
];

// Nurse intake samples: patient details and vitals, no medicines.
const INTAKE_SAMPLES = [
  { label: 'English', lang: 'en-IN', text: 'Patient Ravi Kumar, 35, male, mobile 98765 43210, fever and body pain for two days, BP 130/80, temperature 101, pulse 92, weight 68 kg.' },
  { label: 'Hindi', lang: 'hi-IN', text: 'मरीज का नाम सुनीता है 35 साल महिला मोबाइल 9988776655 पेट दर्द और उल्टी दो दिन से बीपी 110/70 टेम्परेचर 99 वजन 58 किलो' },
  { label: 'Telugu', lang: 'te-IN', text: 'లక్ష్మి గారు 58 సంవత్సరాలు ఆడ ఫోన్ 9123456789 తల నొప్పి మూడు రోజుల నుండి బీపీ 140/90 షుగర్ 210 బరువు 70 కిలోలు' },
];

const MIC_ICON = '<svg viewBox="0 0 24 24" width="52" height="52" aria-hidden="true"><path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V5a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z"/></svg>';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
// YYYY-MM-DD in the clinic's local time zone (toISOString() would give the UTC date).
const localDate = (d = new Date()) => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
const timeOf = (d) => new Date(d).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });

const state = {
  view: 'home',
  settings: loadSettings(),
  visits: [], // saved prescriptions (from the clinic store)
  appointments: [], // nurse intakes in the queue (from the clinic store)
  clinicSig: '',
  flow: 'consult', // what the capture screen is for: 'intake' (nurse) or 'consult' (doctor)
  search: '',
  searchPick: null,
  config: { llmEnabled: false, model: null, provider: null, message: 'AI key not set: using the on-device parser' },
  language: 'en-IN',
  transcript: '',
  draft: null,
  rxId: null,
  listener: null,
  listening: false,
  stopRequested: false,
  spaceHeld: false,
  command: { listener: null, active: false, heard: '' },
  // On-device speech status for the current language: see onDeviceStatus() in speech.js.
  speech: { lang: '', status: 'unknown' },
  discardArmedUntil: 0,
  extracting: false,
  // Hands-free mode (see "hands-free mode" below): the wake-word listener on the desk and its timers.
  hf: {
    wake: null, // the wake-word Listener while it runs
    wakeLive: false, // it has actually started listening (the pulsing dot)
    wakeStartedAt: 0,
    backoff: 250, // restart delay after the browser ends the wake session on its own
    resumeAt: 0,
    awakeUntil: 0, // after "ClinVox" alone: one command without the wake word until then
    awakeVia: null, // 'sarvam' after "Sarvam" alone: the command that follows listens through Sarvam too
    sarvam: false, // "Sarvam, next patient": this patient's dictation and commands go through Sarvam (until the desk)
    lastActivity: Date.now(), // last voice command, for the 30-minute auto-off
    dictation: null, // the hands-free dictation on the capture screen: { heard, startedAt }
    idleWaitSince: 0,
  },
};
state.draft = loadDraft();
state.role = state.settings.role || null; // 'nurse' | 'doctor', remembered on this device
state.language = state.settings.language;

// ---------- shell ----------
// ---------- speech mode: on-device first, cloud only if allowed ----------
// 'local': audio stays on this device. 'cloud': the browser's speech service. 'off': type or Wispr Flow.
// 'server': the microphones listen through the clinic's server speech engine (Sarvam…), set in Settings; the
// hands-free wake word stays on the browser's speech (browserSpeechMode) when that is available.
function speechMode() {
  return serverListening() ? 'server' : browserSpeechMode();
}
function browserSpeechMode() {
  if (!recognitionSupported({ browserOnly: true })) return 'off';
  if (state.speech.status === 'available') return 'local';
  return state.settings.allowCloudSpeech ? 'cloud' : 'off';
}
const micAvailable = () => speechMode() !== 'off';

async function refreshSpeechStatus() {
  const lang = state.language;
  const status = await onDeviceStatus(lang);
  if (lang !== state.language) return; // language changed meanwhile
  state.speech = { lang, status };
  renderBadges();
  if (state.view === 'capture') updateMicUI();
}

function persistDraft() {
  saveDraft(state.draft);
}

function show(view) {
  if (state.view === 'capture' && view !== 'capture') stopListening(true);
  if (view !== 'review') stopCommandListening();
  if (view === 'home') useSarvamForPatient(false); // "Sarvam, next patient" lasts for that patient only
  state.hf.dictation = null; // a hands-free dictation belongs to the capture screen it started on
  state.view = view;
  for (const v of ['home', 'capture', 'review', 'rx']) {
    const el = $(`#view-${v}`);
    el.hidden = v !== view;
    if (v !== view) el.innerHTML = ''; // no stale screens left in the page
  }
  ({ home: renderHome, capture: renderCapture, review: renderReview, rx: renderRx })[view]();
  persistDraft();
  window.scrollTo({ top: 0 });
  // Move keyboard / screen-reader focus to the new screen's heading.
  const heading = $(`#view-${view} h1, #view-${view} h2`);
  if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  syncWake(); // hands-free: the wake word is heard on the desk only
}

let toastTimer;
function toast(message, kind = 'info') {
  if (!message) return;
  const t = $('#toast');
  t.textContent = message;
  t.className = `toast show toast-${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast'; }, 4000);
}

function renderBadges() {
  renderEngineButton();
  const mode = speechMode();
  const ai = state.config.llmEnabled;
  const speech = {
    server: ['badge-ai', `Speech: ${SERVER_SPEECH[state.config.serverSpeech] || 'server'}`, `Dictation, commands and the 🎙 buttons record each phrase here and send it through this ClinVox server to ${SERVER_SPEECH[state.config.serverSpeech] || 'the speech engine'} for the text; the hands-free wake word “ClinVox” stays on the browser's speech. ClinVox never stores audio. Turn it off in Settings to use the browser's speech everywhere.`],
    local: ['badge-local', 'Processing: Local', 'Speech is recognised on this device. Audio never leaves it.'],
    cloud: ['badge-warn', 'Processing: Cloud (demo)', 'On-device speech is not available for this language in this browser, so the browser speech service processes the audio (it may be in the cloud). ClinVox never stores audio. Turn this off in Settings.'],
    off: ['badge-warn', 'Speech: type or Wispr Flow', recognitionSupported() ? 'On-device speech is not available for this language and cloud speech is off in Settings.' : 'Use Chrome or Edge for the live mic, or dictate into the text box with Wispr Flow.'],
  }[mode];
  $('#badges').innerHTML = `
    <span class="badge ${speech[0]}" title="${esc(speech[2])}">🎙 ${speech[1]}</span>
    <span class="badge ${ai ? 'badge-ai' : 'badge-local'}" title="${esc(state.config.message)}">🧠 Extraction: ${ai ? `AI · ${esc(state.config.model)}` : 'Local · AI key not set'}</span>
    <span class="badge ${ai ? 'badge-warn' : 'badge-local'}" title="${ai ? 'Records stay in the clinic (this ClinVox server). The transcript text, never audio, is sent to the AI model for extraction.' : 'Records stay in the clinic, on this ClinVox server. Nothing is sent to any cloud.'}">🔒 ${ai ? 'Records in the clinic · text sent to AI' : 'Records stay in the clinic'}</span>`;
}

// ---------- hands-free mode ----------
// On the desk, one continuous recognition listens only for the wake word: "ClinVox, next patient" (doctor),
// "ClinVox, new patient" (nurse). The command opens the patient and starts the dictation by itself; "done"
// (or a pause) ends it, the record is structured and read back, and the review screen keeps listening for the
// usual commands. "Save" still goes through the safety gate, and nothing is ever saved without it. After the
// save the desk listens for the wake word again. Only one recognition is ever open at a time.
const HF_SILENCE_MS = 3500; // a pause this long, after something was said, ends the dictation
const HF_AWAKE_MS = 6000; // after "ClinVox" alone: one command without the wake word
const HF_IDLE_OFF_MS = 30 * 60 * 1000; // hands-free turns itself off after 30 minutes without a voice command
const HF_NOTHING_SAID_MS = 2 * 60 * 1000; // a dictation in which nothing is said gives up after this
const HF_FATAL = new Set(['not-allowed', 'service-not-allowed', 'audio-capture', 'language-not-supported']);
const HF_ALTERNATIVES = 5; // the browser's guesses per phrase that are searched for the wake word
// Testing aid: open ClinVox with ?hfdebug in the address (e.g. localhost:3000/?hfdebug) to see every phrase
// the desk microphone hears as a toast, and what it became.
const HF_DEBUG = (() => { try { return new URLSearchParams(location.search).has('hfdebug'); } catch { return false; } })();

const handsFreeOn = () => Boolean(state.settings.handsFree) && micAvailable();

// In hands-free mode a reply is never spoken into an open command microphone (it could hear "Say Save…").
function speak(text, opts) {
  if (state.command.listener && handsFreeOn()) stopCommandListening();
  speakNow(text, opts);
}

function hfStatusText() {
  if (!micAvailable()) return 'Hands-free · needs the live microphone (Chrome or Edge)';
  if (document.hidden) return 'Hands-free · paused while this tab is hidden';
  if (state.view === 'home') {
    if (!state.role) return 'Hands-free · choose Nurse or Doctor first';
    if (Date.now() < state.hf.awakeUntil) return 'Hands-free · yes? Say the command';
    const or = state.config.serverSpeech === 'sarvam' ? ' (or “Sarvam, …” to listen with Sarvam)' : '';
    return state.role === 'nurse' ? `Hands-free · say “ClinVox, new patient”${or}` : `Hands-free · say “ClinVox, next patient”${or}`;
  }
  if (state.view === 'capture') return `Hands-free · dictating${state.hf.sarvam ? ' with Sarvam' : ''}: say “done” when you finish`;
  if (state.view === 'review') return `Hands-free · say ${state.draft?.kind === 'intake' ? '“Send”' : '“Save”'}, a change, or “Read back”`;
  return 'Hands-free · go back to the desk to use “ClinVox”';
}

function renderHandsFree() {
  const on = Boolean(state.settings.handsFree);
  $('#btn-handsfree')?.setAttribute('aria-pressed', String(on));
  const box = $('#hf-status');
  if (!box) return;
  box.hidden = !on;
  if (!on) return;
  const text = hfStatusText();
  const t = $('#hf-text');
  if (t.textContent !== text) t.textContent = text; // aria-live: only real changes are announced
  $('#hf-dot').classList.toggle('is-live', state.hf.wakeLive);
}

function setHandsFree(on, { reason = '' } = {}) {
  const was = Boolean(state.settings.handsFree);
  if (on && !micAvailable()) {
    toast(recognitionSupported()
      ? 'Hands-free needs live speech: allow cloud speech in Settings, or download on-device speech on the dictation screen.'
      : 'Hands-free needs the live microphone: open ClinVox in Chrome or Edge.', 'warn');
    on = false;
  }
  state.settings = { ...state.settings, handsFree: on };
  saveSettings(state.settings);
  state.hf.awakeUntil = 0;
  if (on) {
    state.hf.lastActivity = Date.now();
    state.hf.backoff = 250;
    state.hf.resumeAt = 0;
    if (!was) {
      toast(state.role === 'nurse'
        ? 'Hands-free on. Say “ClinVox, new patient” to start and “done” to finish.'
        : 'Hands-free on. Say “ClinVox, next patient” to start, “done” to finish, then “save”.', 'ok');
      speak('Hands-free on.');
    }
  } else {
    stopWake();
    state.hf.dictation = null;
    if (was && reason) toast(reason, 'warn');
  }
  renderHandsFree();
  syncWake();
}

function handsFreeFatal(code) {
  setHandsFree(false, { reason: `Hands-free turned off. ${speechErrorMessage(code) || code}` });
}

let wakeTimer = null;
function scheduleWake(ms) {
  clearTimeout(wakeTimer);
  wakeTimer = setTimeout(syncWake, Math.max(0, ms));
}

// Start or stop the wake-word listener to match the screen: it runs only on the desk of a chosen role,
// while the tab is visible and no other recognition is open.
function syncWake() {
  renderHandsFree();
  // The desk, and an open prescription ("ClinVox, explain to the patient", "ClinVox, pharmacist check").
  const wanted = handsFreeOn() && (state.view === 'home' || state.view === 'rx') && Boolean(state.role) && !document.hidden && !state.hf.switching;
  if (!wanted) { stopWake(); return; }
  if (state.hf.wake) return;
  const wait = state.hf.resumeAt - Date.now();
  if (wait > 0) { scheduleWake(wait); return; }
  if (state.listener || state.command.listener || state.field?.listener || state.nurseVoice || state.dispenseVoice || state.patientVoice || state.explaining) { scheduleWake(300); return; }
  if (recognitionsLive() > 0) {
    // A recognition that was just stopped is still closing. (If its end never arrives, go ahead after 4 s.)
    if (!state.hf.idleWaitSince) state.hf.idleWaitSince = Date.now();
    if (Date.now() - state.hf.idleWaitSince < 4000) { scheduleWake(250); return; }
  }
  state.hf.idleWaitSince = 0;
  startWake();
}

function startWake() {
  const listener = new Listener({
    lang: state.language,
    continuous: true,
    // The wake word on the browser's speech (quick, free, nothing leaves for it); server speech only if the
    // browser cannot listen here.
    engine: browserSpeechMode() !== 'off' ? 'browser' : null,
    processLocally: browserSpeechMode() === 'local',
    maxAlternatives: HF_ALTERNATIVES,
    onStart: () => {
      if (state.hf.wake !== listener) return;
      state.hf.wakeLive = true;
      state.hf.wakeStartedAt = Date.now();
      renderHandsFree();
    },
    onFinal: (t, alts) => { if (state.hf.wake === listener) onWakeHeard(t, alts); },
    onError: (code) => {
      if (state.hf.wake !== listener) return;
      if (HF_FATAL.has(code)) handsFreeFatal(code);
      else if (code === 'server-speech') toast(speechErrorMessage(code), 'warn');
    },
    onEnd: () => {
      if (state.hf.wake !== listener) return; // stopped on purpose
      // The browser ends continuous sessions on its own (silence, time limit, network): listen again,
      // waiting a little longer each time a session ends quickly.
      const quick = !state.hf.wakeLive || Date.now() - state.hf.wakeStartedAt < 3000;
      state.hf.backoff = quick ? Math.min(8000, state.hf.backoff * 2) : 250;
      state.hf.resumeAt = Date.now() + state.hf.backoff;
      state.hf.wake = null;
      state.hf.wakeLive = false;
      syncWake();
    },
  });
  state.hf.wake = listener;
  state.hf.wakeStartedAt = Date.now();
  if (!listener.start()) {
    state.hf.wake = null;
    state.hf.backoff = Math.min(8000, state.hf.backoff * 2);
    state.hf.resumeAt = Date.now() + state.hf.backoff;
    scheduleWake(state.hf.backoff);
  }
  renderHandsFree();
}

function stopWake() {
  const l = state.hf.wake;
  if (!l) return;
  state.hf.wake = null;
  state.hf.wakeLive = false;
  l.abort();
  renderHandsFree();
}

// Resolves once every recognition has really ended (stop and abort end them asynchronously).
function waitForIdle(ms = 1500) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const check = () => (recognitionsLive() === 0 || Date.now() - t0 > ms ? resolve() : setTimeout(check, 40));
    check();
  });
}

function onWakeHeard(text, alts = []) {
  const awake = Date.now() < state.hf.awakeUntil;
  // The best guess first, then the browser's other guesses for the same phrase.
  const guesses = [text, ...(alts || []).filter((a) => a && a !== text)];
  const found = parseWakeAlternatives(guesses, { role: state.role, awake });
  const hit = found ? found.hit : null;
  // For testing: every phrase the desk microphone finished, and what it became (browser console).
  console.info('[hands-free] heard:', JSON.stringify(guesses), '→', hit ? `${hit.intent} (from "${found.text}")` : 'no command');
  if (HF_DEBUG) toast(`🎙 Heard “${String(text).trim()}”${hit ? ` → ${hit.intent}` : ' → nothing'}`, hit ? 'ok' : 'info');
  if (!hit) {
    // A command for the other desk ("ClinVox, next patient" on the nurse desk): say what works here.
    const hint = wakeHint(text, { role: state.role, awake });
    if (hint) { state.hf.lastActivity = Date.now(); state.hf.awakeUntil = 0; toast(hint, 'warn'); speak(hint); return; }
    // "ClinVox" was heard but what followed is not a command: show what was heard, so the doctor knows why
    // nothing happened. Shown, never spoken: the wake microphone is open and would hear it.
    const withWake = guesses.find((g) => heardWakeWord(g));
    if (withWake) {
      toast(`Heard “${String(withWake).trim()}”, which is not a command. Say: ${state.role === 'nurse' ? 'ClinVox, new patient' : 'ClinVox, next patient'}.`, 'warn');
    }
    // Anything else is not said to ClinVox and is ignored silently.
    return;
  }
  state.hf.lastActivity = Date.now();
  const viaSarvam = hit.wakeWord === 'sarvam' || (awake && state.hf.awakeVia === 'sarvam');
  state.hf.awakeUntil = 0;
  state.hf.awakeVia = null;
  if (hit.intent === 'wake') {
    state.hf.awakeUntil = Date.now() + HF_AWAKE_MS;
    state.hf.awakeVia = viaSarvam ? 'sarvam' : null;
    renderHandsFree();
    setTimeout(renderHandsFree, HF_AWAKE_MS + 50);
    speak('Yes?');
    return;
  }
  runWakeIntent(hit.intent, { ...hit, viaSarvam });
}

async function runWakeIntent(intent, hit = null) {
  renderHandsFree();
  if (intent === 'off') {
    setHandsFree(false);
    toast('Hands-free off. Tap 🎙 Hands-free to turn it on again.', 'info');
    speak('Hands-free off.');
    return;
  }
  if (intent === 'useSarvam' || intent === 'useBrowser') { setListenEngine(intent === 'useSarvam' ? 'server' : 'browser', { spoken: true }); return; }
  if (intent === 'print') { printNextReady(); return; }
  if (intent === 'printHandover') { printNextReady({ handover: true }); return; }
  if (intent === 'handover') { handOverByVoice(); return; }
  if (intent === 'explain' || intent === 'dispense') {
    if (hit?.viaSarvam) useSarvamForPatient(true);
    voiceOnPrescription(intent, hit?.lang);
    return;
  }
  if (intent === 'next' && !queueInfo().waiting.length) {
    toast('Nobody is waiting.', 'info');
    speak('Nobody is waiting.');
    return;
  }
  // Close the wake microphone completely before the dictation opens its own.
  state.hf.switching = true;
  stopWake();
  await waitForIdle();
  state.hf.switching = false;
  if (state.view === 'rx') show('home'); // "ClinVox, next patient" said over an open prescription
  if (state.view !== 'home' || !handsFreeOn()) { syncWake(); return; }
  if (hit?.viaSarvam && ['next', 'walkin', 'intake'].includes(intent)) useSarvamForPatient(true);
  if (intent === 'next') {
    const next = queueInfo().waiting[0];
    if (!next) { syncWake(); speak('Nobody is waiting.'); return; }
    startConsult(next); // exactly what "Call next patient" does…
    stopSpeaking(); // …then what "Dictate prescription" does
    state.appendMode = true;
    state.transcript = '';
    show('capture');
  } else if (intent === 'walkin') startNew();
  else if (intent === 'intake') startIntake();
  else { syncWake(); return; }
  if (state.view === 'capture' && handsFreeOn()) startListening(); // as if the mic were tapped
}

// "ClinVox, explain to the patient" / "ClinVox, pharmacist check": the prescription on screen, or else the newest
// one saved today, is opened and the explanation (or the pharmacist's microphone) starts with no tap.
function voiceTargetVisit() {
  if (state.view === 'rx' && state.rxId) return state.visits.find((v) => v.id === state.rxId) || null;
  return state.visits.filter((v) => sameDay(v.confirmedAt)).sort((a, b) => (b.confirmedAt || 0) - (a.confirmedAt || 0))[0] || null;
}

async function voiceOnPrescription(intent, lang) {
  const v = voiceTargetVisit();
  if (!v) { toast('No saved prescription yet.', 'info'); speak('There is no prescription yet.'); return; }
  // The wake microphone stays closed (switching) until the next microphone is open, so it can't take the
  // pharmacist's or the patient's words.
  state.hf.switching = true;
  stopWake();
  await waitForIdle();
  if (state.view !== 'rx' || state.rxId !== v.id) { state.rxId = v.id; show('rx'); }
  if (intent === 'explain') {
    openPanel('explain');
    // "hindi mein samjhao", "telugu lo cheppandi": the language said wins
    if (lang && $('#explain-lang') && lang in PATIENT_LANGS) { $('#explain-lang').value = lang; state.teach = null; renderExplainLines(v, lang); }
    explainToPatient(v.id); // marks itself busy before its first await
    state.hf.switching = false;
    return;
  }
  openPanel('dispense');
  const mic = $('#btn-dispense-mic');
  if (!mic) { state.hf.switching = false; $('#dispense-text')?.focus(); speak('Type the medicine you picked.'); scheduleWake(300); return; }
  await say('Say the medicine you picked.', 'en-IN');
  mic.click(); // opens the pharmacist's microphone at once (the wake one is already closed)
  state.hf.switching = false;
}

// The prescription open on screen (nurse), if it has not been handed over yet.
function shownReadyAppt() {
  if (state.view !== 'rx' || !state.rxId) return null;
  const a = apptForVisit(state.rxId);
  return a && a.status !== 'completed' ? a : null;
}

// Nurse: "print" prints the prescription on screen, else the oldest one ready and not printed yet.
// "print and hand over" also marks it handed over once the print dialog closes.
function printNextReady({ handover = false } = {}) {
  const ready = state.appointments.filter((a) => isReady(a) && a.visitId && !a.printedAt).sort((a, b) => (a.doneAt || 0) - (b.doneAt || 0));
  const a = shownReadyAppt() || ready[0];
  if (!a) { toast('Nothing is ready to print.', 'info'); speak('Nothing is ready to print.'); return; }
  toast(`🖨 Printing Token ${a.token}: ${a.patient?.name || ''}${handover ? ', then handing over' : ''}`, 'ok');
  printFromDesk(a.id, { backToDesk: true, handover });
}

// Nurse: "hand over" / "de diya" / "ichcheshanu": the prescription on screen, else the one printed last.
function handOverByVoice() {
  const ready = state.appointments.filter((a) => isReady(a) && a.visitId);
  const printed = ready.filter((a) => a.printedAt).sort((a, b) => (b.printedAt || 0) - (a.printedAt || 0));
  const a = shownReadyAppt() || printed[0] || (ready.length === 1 ? ready[0] : null);
  if (!a) {
    const msg = ready.length ? 'Print it first, or say print and hand over.' : 'Nothing is waiting to be handed over.';
    toast(msg, 'info'); speak(msg); return;
  }
  markHandedOver(a.id, { spoken: true });
}

// The 🎙 button on the nurse desk and the prescription page: one command, no wake word needed.
const NURSE_VOICE_HELP = 'Say “print”, “print and hand over”, “hand over” or “explain in Hindi / Telugu” (English, Hindi or Telugu)';
function nurseVoiceButton() {
  return micAvailable() ? `<button class="btn btn-voice" type="button" id="btn-nurse-voice" title="${esc(NURSE_VOICE_HELP)}">🎙 Print / hand over / explain by voice</button>` : '';
}
async function nurseVoiceCommand(btn) {
  if (state.nurseVoice) { state.nurseVoice.stop(); return; }
  stopSpeaking();
  // Hands-free may be listening for "ClinVox": stop it first, so only one microphone is ever open.
  if (state.hf?.wake) { stopWake(); await waitForIdle(); }
  let heard = '';
  const listener = new Listener({
    lang: state.language,
    processLocally: speechMode() === 'local',
    onStart: () => { btn?.classList.add('is-on'); toast(`🎙 ${NURSE_VOICE_HELP}`, 'info'); },
    onInterim: (t) => { heard = t || heard; },
    onFinal: (t) => { heard = t || heard; if (heard.trim()) listener.stop(); }, // one command, then act on it
    onEnd: () => {
      state.nurseVoice = null;
      btn?.classList.remove('is-on');
      scheduleWake(300); // hands-free (if on) listens for "ClinVox" again
      if (!heard.trim()) { toast('Nothing heard.', 'info'); return; }
      const hit = parseWake(heard, { role: 'nurse', awake: true });
      if (hit && ['print', 'printHandover', 'handover', 'explain'].includes(hit.intent)) runWakeIntent(hit.intent, hit);
      else { toast(`Not understood: “${heard}”. ${NURSE_VOICE_HELP}.`, 'warn'); speak('Say print, print and hand over, hand over, or explain.'); }
    },
    onError: (code) => { if (code !== 'no-speech' && code !== 'aborted') toast(speechErrorMessage(code), 'warn'); },
  });
  state.nurseVoice = listener;
  if (!listener.start()) { state.nurseVoice = null; toast('Could not start the microphone.', 'warn'); scheduleWake(300); }
}

// Hands-free dictation said nothing ("done" straight away, or a long silence): go back where it started.
function nothingDictated() {
  toast('Nothing was dictated.', 'info');
  state.transcript = '';
  if (state.appendMode && state.draft) {
    state.appendMode = false;
    show('review');
    if (synthesisSupported()) readBack();
    return;
  }
  show('home');
  speak('Nothing was dictated.');
}

// Runs a few times a second while hands-free is on: keeps the right microphone open for the screen
// (wake word on the desk, dictation on the capture screen, commands on the review screen).
function handsFreeTick() {
  if (!state.settings.handsFree) return;
  renderHandsFree();
  if (!micAvailable() || state.hf.switching) return;
  if (state.view === 'home' && Date.now() - state.hf.lastActivity > HF_IDLE_OFF_MS) {
    setHandsFree(false, { reason: 'Hands-free turned off after 30 minutes without a voice command. Tap 🎙 Hands-free to turn it on again.' });
    return;
  }
  if (state.view === 'home') { syncWake(); return; }
  if (document.hidden || recognitionsLive() > 0 || isSpeaking() || saving || state.extracting || state.command.busy || $('#dlg-settings').open) return;
  if (state.view === 'capture' && state.hf.dictation && !state.listener) { startListening(); return; } // the browser ended it: go on
  if (state.view === 'review' && state.draft && !state.command.listener && !state.field) listenForCommand();
}

// ---------- home ----------
// Structured OPD data for the clinic or health department (Activity 3): today's numbers + CSV export.
function opdSummary() {
  if (!state.visits.length) return '';
  const s = summarizeDay(state.visits);
  const list = (items) => (items.length
    ? items.slice(0, 5).map((x) => `<span class="chip">${esc(x.name)}<strong class="chip-count">${x.count}</strong></span>`).join(' ')
    : '<span class="muted">None yet today</span>');
  return `<div class="card opd-summary">
      <div class="card-head"><h2>OPD summary · today</h2><button class="btn btn-ghost btn-sm" id="btn-csv" type="button">Export CSV (all visits)</button></div>
      <div class="opd-stats">
        <div class="stat"><strong>${s.visits}</strong><span>visits confirmed</span></div>
        <div class="stat"><strong>${s.confirmedByVoice}</strong><span>confirmed by voice</span></div>
        <div class="stat"><strong>${s.medicines}</strong><span>medicines prescribed</span></div>
        <div class="stat"><strong>${s.followUps}</strong><span>follow-ups booked</span></div>
      </div>
      <div class="opd-lists">
        <p><span class="rx-label">Top complaints</span>${list(s.topComplaints)}</p>
        <p><span class="rx-label">Medicines</span>${list(s.topMedicines)}</p>
      </div>
      <p class="muted small">Structured OPD data for the clinic or health department. The CSV is created on this device and is not uploaded.</p>
    </div>`;
}

function visitRow(v) {
  const meds = (v.medications || []).map((m) => m.drug).join(', ') || 'No medicines';
  const isToday = new Date(v.confirmedAt).toDateString() === new Date().toDateString();
  const sub = [formatAge(v.patient?.age), v.patient?.sex].filter(Boolean).join(' · ');
  return `<button class="visit" type="button" data-visit="${esc(v.id)}">
      <span class="visit-time">${timeOf(v.confirmedAt)}<small>${isToday ? 'today' : formatDate(v.confirmedAt)}</small></span>
      <span class="visit-name">${esc(v.patient?.name || 'Unnamed')}<small>${esc(sub)}</small></span>
      <span class="visit-meds">${esc(meds)}</span>
      <span class="chip chip-ok">Confirmed${v.confirmedBy === 'voice' ? ' by voice' : ''}</span>
    </button>`;
}

// ---------- clinic data: queue + saved prescriptions ----------
async function refreshClinic({ quiet = true } = {}) {
  try {
    const data = await fetchClinic();
    const sig = JSON.stringify([data.appointments.map((a) => [a.id, a.status]), data.visits.map((v) => [v.id, v.editedAt || v.confirmedAt])]);
    state.appointments = data.appointments || [];
    state.visits = data.visits || [];
    const { events, snapshot } = queueEvents(state.queueSnap || null, state.appointments);
    state.queueSnap = snapshot;
    if (events.length && callTokensHere()) events.forEach(queueAnnouncement);
    const readyIds = state.appointments.filter(isReady).map((a) => a.id);
    if (state.role === 'nurse' && state.readyIds) {
      const fresh = state.appointments.filter((a) => isReady(a) && !state.readyIds.includes(a.id));
      if (fresh.length) toast(`🖨 Prescription ready to print: ${fresh.map((a) => `Token ${a.token} ${a.patient?.name || ''}`).join(', ')}`, 'ok');
    }
    state.readyIds = readyIds;
    if (sig !== state.clinicSig) {
      state.clinicSig = sig;
      if (state.view === 'home') updateDesk();
    } else if (state.view === 'home') {
      updateWaitTimes();
    }
    return true;
  } catch (err) {
    if (err instanceof PinRequired) { await askPin(); return false; }
    if (!quiet) toast(`Could not reach the clinic server: ${err.message}`, 'error');
    return false;
  }
}

// ---------- calling tokens aloud ----------
// When the doctor calls a patient in (or presses "Call again"), the nurse desk (in the waiting area)
// chimes and says "Token 5, Ravi, please go to the doctor's room" in the patient's language first, then the clinic's other languages. It waits until no microphone
// is open, so an announcement is never heard as a command.
const callTokensHere = () => (state.settings.callTokens ?? (state.role === 'nurse')) && synthesisSupported();
function queueAnnouncement({ kind, appt }) {
  state.announcements = state.announcements || [];
  if (kind === 'call') toast(`📢 Calling Token ${appt.token}: ${appt.patient?.name || ''} to the doctor`, 'info');
  state.announcements.push({ kind, appt });
  pumpAnnouncements();
}
function pumpAnnouncements() {
  const list = state.announcements || [];
  if (!list.length || state.announcing) return;
  const micOpen = state.listening || state.command.listener || state.nurseVoice || state.field || saving;
  if (micOpen || isSpeaking() || !['home', 'rx'].includes(state.view)) return;
  const { kind, appt } = list.shift();
  state.announcing = true;
  const done = () => { state.announcing = false; setTimeout(pumpAnnouncements, 400); };
  chime().then(() => speakSequence(announcementQueue(kind, appt, state.settings.announceLangs || ['en']), { onEnd: done }));
}

let pinAsked = false;
async function askPin() {
  if (pinAsked) return;
  pinAsked = true;
  const pin = window.prompt('Enter the clinic PIN to see the queue and patient records:');
  pinAsked = false;
  if (pin != null) { setPin(pin.trim()); await refreshClinic({ quiet: false }); }
}

const sameDay = (t) => new Date(t).toDateString() === new Date().toDateString();
const minutesSince = (t) => Math.max(0, Math.round((Date.now() - t) / 60000));

// Today's queue with an estimated wait: the average of today's consultation times (3 to 30 min, default 8).
function queueInfo() {
  const today = state.appointments.filter((a) => sameDay(a.createdAt) && a.status !== 'cancelled').sort((a, b) => a.token - b.token);
  const timed = today.filter((a) => a.calledAt && a.doneAt).map((a) => (a.doneAt - a.calledAt) / 60000);
  const avg = timed.length ? Math.min(30, Math.max(3, timed.reduce((x, y) => x + y, 0) / timed.length)) : 8;
  const waiting = today.filter((a) => a.status === 'waiting');
  const busy = today.some((a) => a.status === 'with-doctor');
  const eta = (a) => Math.round((waiting.indexOf(a) + (busy ? 0.5 : 0)) * avg);
  return { today, waiting, busy, avg, eta };
}

const isReady = (a) => a.status === 'ready' || a.status === 'done';
const vitalsOf = (x) => (x.findings || []).join(' · ');
const complaintsOf = (x) => (x.complaints || []).map((c) => c.symptom + (c.durationDays ? ` (${formatDays(c.durationDays)})` : '')).join(', ');
const whoLine = (p = {}) => [formatAge(p.age), p.sex, p.phone ? `📞 ${p.phone}` : ''].filter(Boolean).join(' · ');

function queueRow(a, info, forDoctor) {
  const status = {
    waiting: `<span class="chip chip-warn" data-wait="${a.createdAt}">Waiting ${minutesSince(a.createdAt)} min</span>${info.waiting.indexOf(a) === 0 ? '<span class="chip chip-ok">Next</span>' : `<span class="muted small">~${info.eta(a)} min</span>`}`,
    'with-doctor': '<span class="chip chip-ai">With doctor</span>',
    ready: `<span class="chip chip-ready">Ready to print</span>${a.printedAt ? '<span class="chip chip-ok">Printed</span>' : ''}`,
    done: '<span class="chip chip-ready">Ready to print</span>',
    completed: '<span class="chip chip-ok">Handed over ✓</span>',
  }[a.status] || '';
  const action = forDoctor && (a.status === 'waiting' || a.status === 'with-doctor')
    ? `<button class="btn ${a.status === 'with-doctor' ? 'btn-primary' : ''} btn-sm" type="button" data-start="${esc(a.id)}">${a.status === 'with-doctor' ? 'Continue' : 'Start'} →</button>`
    : !forDoctor && isReady(a) && a.visitId
      ? `<button class="btn btn-primary btn-sm" type="button" data-print="${esc(a.id)}">🖨 Print</button>
         <button class="btn btn-sm" type="button" data-handover="${esc(a.id)}">✓ Handed over</button>`
      : a.visitId ? `<button class="btn btn-ghost btn-sm" type="button" data-open-visit="${esc(a.visitId)}">Prescription</button>` : '';
  return `<div class="queue-row ${a.status}">
      <span class="token" aria-label="Token ${a.token}">${a.token}</span>
      <span class="q-main"><strong>${esc(a.patient?.name || 'Unnamed')}</strong> <span class="muted">${esc(whoLine(a.patient))}</span>
        <small>${esc(complaintsOf(a) || 'No complaints recorded')}${vitalsOf(a) ? ` · ${esc(vitalsOf(a))}` : ''}</small></span>
      <span class="q-status">${status}</span>
      <span class="q-action">${action}</span>
    </div>`;
}

function renderHome() {
  if (!state.role) { renderRoleChooser(); return; }
  if (state.role === 'nurse') renderNurseHome(); else renderDoctorHome();
  updateDesk();
}

function renderRoleChooser() {
  $('#view-home').innerHTML = `
    <div class="card hero-roles">
      <h1>Who is using this device?</h1>
      <p class="muted">Speak in English, Hindi or Telugu, or a mix. The nurse records the patient and vitals; the doctor reviews, dictates the prescription, saves and prints.</p>
      <div class="role-grid">
        <button class="role-card" type="button" data-role="nurse"><span class="role-icon" aria-hidden="true">👩‍⚕️</span><strong>Nurse</strong><span>Patient intake and vitals by voice, past prescriptions, send to the doctor's queue</span></button>
        <button class="role-card" type="button" data-role="doctor"><span class="role-icon" aria-hidden="true">🩺</span><strong>Doctor</strong><span>Waiting queue, patient history, dictate the prescription, “save and print”</span></button>
      </div>
    </div>`;
  $$('[data-role]').forEach((b) => { b.onclick = () => setRole(b.dataset.role); });
}

function setRole(role) {
  state.role = role;
  state.settings = { ...state.settings, role };
  saveSettings(state.settings);
  renderRoleButton();
  show('home');
}

function renderRoleButton() {
  const b = $('#btn-role');
  if (!b) return;
  b.textContent = state.role === 'nurse' ? '👩‍⚕️ Nurse · switch' : state.role === 'doctor' ? '🩺 Doctor · switch' : 'Choose role';
}

function draftRow() {
  if (!state.draft) return '';
  const what = state.draft.kind === 'intake' ? 'Intake · not sent' : 'Draft · not saved';
  return `<button class="visit draft" type="button" id="btn-resume"><span class="chip chip-warn">${what}</span><span class="visit-name">${esc(state.draft.patient?.name || 'Unnamed patient')}</span><span class="muted">Continue →</span></button>`;
}

function searchCard() {
  return `<div class="card">
      <div class="card-head"><h2>Find a patient</h2><span class="muted">past prescriptions and visits</span></div>
      <input id="search" class="search" type="search" placeholder="Name or mobile number" value="${esc(state.search)}" autocomplete="off" aria-label="Search patients by name or mobile number">
      <div id="search-results"></div>
    </div>`;
}

function renderNurseHome() {
  $('#view-home').innerHTML = `
    <div class="hero card">
      <div class="hero-text">
        <h1>Nurse desk</h1>
        <p>Say the patient's name, age, sex, mobile number, complaints and vitals in any mix of English, Hindi and Telugu. Check it, then send it to the doctor's queue.</p>
      </div>
      <button class="btn btn-primary btn-xl" id="btn-intake" type="button"><span aria-hidden="true">🎙</span> New patient intake</button>
    </div>
    <div class="card card-ready" id="ready-card">
      <div class="card-head"><h2>🖨 From the doctor: ready to print</h2><span class="muted" id="ready-count"></span>${nurseVoiceButton()}</div>
      <div id="ready" class="queue"></div>
    </div>
    <div class="card">
      <div class="card-head"><h2>Today's queue</h2><span class="muted" id="queue-summary"></span></div>
      ${draftRow()}
      <div id="queue" class="queue"></div>
    </div>
    ${searchCard()}`;
  $('#btn-intake').onclick = startIntake;
  const nv = $('#btn-nurse-voice');
  if (nv) nv.onclick = () => nurseVoiceCommand(nv);
  bindHomeCommon();
}

function renderDoctorHome() {
  $('#view-home').innerHTML = `
    <div class="hero card">
      <div class="hero-text">
        <h1>Doctor's desk</h1>
        <p>Patients sent by the nurse wait here with their vitals and history. Open one, dictate the prescription, then say <strong>“save”</strong>: it goes back to the nurse for printing.</p>
      </div>
      <div class="hero-actions">
        <button class="btn btn-primary btn-xl" id="btn-callnext" type="button">▶ Call next patient</button>
        <button class="btn btn-ghost" id="btn-walkin" type="button">🎙 Walk-in (no intake)</button>
        ${engineSwitchHtml()}
      </div>
    </div>
    <div class="card">
      <div class="card-head"><h2>Waiting for you</h2><span class="muted" id="queue-summary"></span></div>
      ${draftRow()}
      <div id="queue" class="queue"></div>
    </div>
    <div class="card">
      <div class="card-head"><h2>Today's prescriptions</h2><span class="muted" id="rx-count"></span></div>
      <div id="rx-list"></div>
    </div>
    <div id="opd-summary"></div>
    ${searchCard()}`;
  $('#btn-walkin').onclick = startNew;
  $('#btn-callnext').onclick = () => { const next = queueInfo().waiting[0]; if (next) startConsult(next); };
  bindHomeCommon();
}

function bindHomeCommon() {
  $('#btn-resume')?.addEventListener('click', () => show('review'));
  $('#view-home').onclick = (e) => {
    if (e.target.closest('#btn-csv')) {
      download(`clinvox-opd-visits-${localDate()}.csv`, visitsToCsv(state.visits), 'text/csv;charset=utf-8');
      toast('CSV of confirmed visits downloaded.', 'ok');
      return;
    }
    const start = e.target.closest('[data-start]');
    if (start) { const a = state.appointments.find((x) => x.id === start.dataset.start); if (a) startConsult(a); return; }
    const open = e.target.closest('[data-open-visit], [data-visit]');
    if (open) { state.rxId = open.dataset.openVisit || open.dataset.visit; show('rx'); return; }
    const pr = e.target.closest('[data-print]');
    if (pr) { printFromDesk(pr.dataset.print); return; }
    const ho = e.target.closest('[data-handover]');
    if (ho) { markHandedOver(ho.dataset.handover); return; }
    const pick = e.target.closest('[data-pick]');
    if (pick) { state.searchPick = JSON.parse(pick.dataset.pick); renderSearch(); }
  };
  const search = $('#search');
  search.oninput = () => { state.search = search.value; state.searchPick = null; renderSearch(); };
  renderSearch();
}

// Re-draw only the live parts of the desk (queue, today's list), so typing in the search box is never interrupted.
function updateDesk() {
  if (state.view !== 'home' || !state.role) return;
  const info = queueInfo();
  const q = $('#queue');
  if (!q) return;
  const forDoctor = state.role === 'doctor';
  const rows = forDoctor ? info.today.filter((a) => a.status === 'waiting' || a.status === 'with-doctor') : info.today;
  const readyBox = $('#ready');
  if (readyBox) {
    const ready = state.appointments.filter(isReady).sort((a, b) => (a.doneAt || 0) - (b.doneAt || 0));
    readyBox.innerHTML = ready.length
      ? ready.map((a) => readyRow(a)).join('')
      : '<p class="empty">Nothing to print. Prescriptions saved by the doctor appear here.</p>';
    $('#ready-count').textContent = `${ready.length} waiting for print`;
    $('#ready-card').classList.toggle('has-items', ready.length > 0);
  }
  q.innerHTML = rows.length
    ? rows.map((a) => queueRow(a, info, forDoctor)).join('')
    : `<p class="empty">${forDoctor ? 'Nobody is waiting. Patients sent by the nurse appear here automatically.' : 'No patients yet today. Tap “New patient intake”.'}</p>`;
  $('#queue-summary').textContent = `${info.waiting.length} waiting${info.busy ? ' · 1 with doctor' : ''} · ~${Math.round(info.avg)} min per patient${storeMode() === 'local' ? ' · this device only' : ''}`;
  const next = $('#btn-callnext');
  if (next) {
    next.disabled = !info.waiting.length;
    next.textContent = info.waiting.length ? `▶ Call next patient (Token ${info.waiting[0].token}, ${info.waiting[0].patient?.name || ''})` : '▶ No one waiting';
  }
  const list = $('#rx-list');
  if (list) {
    const todays = state.visits.filter((v) => sameDay(v.confirmedAt)).sort((a, b) => b.confirmedAt - a.confirmedAt);
    list.innerHTML = todays.length
      ? `<div class="visit-list">${todays.map(visitRow).join('')}</div><div class="card-foot"><button class="btn btn-ghost btn-sm" id="btn-clear" type="button">Clear all records</button></div>`
      : '<p class="empty">No prescriptions saved today yet.</p>';
    $('#rx-count').textContent = `${todays.length} today`;
    bindClearAll();
  }
  const opd = $('#opd-summary');
  if (opd) opd.innerHTML = opdSummary();
}

function updateWaitTimes() {
  $$('[data-wait]').forEach((el) => { el.textContent = `Waiting ${minutesSince(Number(el.dataset.wait))} min`; });
}

function bindClearAll() {
  const clear = $('#btn-clear');
  if (!clear) return;
  clear.onclick = async () => {
    if (!clear.dataset.armed) {
      clear.dataset.armed = '1';
      clear.textContent = `Click again to delete all ${state.visits.length} prescription(s) and the queue`;
      setTimeout(() => { if (clear.isConnected) { delete clear.dataset.armed; clear.textContent = 'Clear all records'; } }, 5000);
      return;
    }
    try {
      await clearAll();
      toast('All records cleared.', 'ok');
      await refreshClinic();
      updateDesk();
    } catch (err) { toast(`Could not clear: ${err.message}`, 'error'); }
  };
}

// ---------- patient search and history ----------
function renderSearch() {
  const box = $('#search-results');
  if (!box) return;
  if (state.searchPick) {
    box.innerHTML = `<div class="hist-picked"><strong>${esc(state.searchPick.name)}</strong> <span class="muted">${esc(whoLine(state.searchPick))}</span></div>${historyHTML(state.searchPick, {})}`;
    return;
  }
  const q = state.search.trim().toLowerCase();
  if (q.length < 2) { box.innerHTML = ''; return; }
  const digits = q.replace(/\D/g, '');
  const seen = new Map();
  for (const x of [...state.visits, ...state.appointments].sort((a, b) => (b.confirmedAt || b.createdAt) - (a.confirmedAt || a.createdAt))) {
    const p = x.patient || {};
    const hit = (p.name || '').toLowerCase().includes(q) || (digits.length >= 3 && (p.phone || '').includes(digits));
    if (!hit) continue;
    const key = p.phone || `${(p.name || '').toLowerCase()}|${p.age ?? ''}`;
    if (!seen.has(key)) seen.set(key, { name: p.name, age: p.age, sex: p.sex, phone: p.phone || '', last: x.confirmedAt || x.createdAt });
  }
  const found = [...seen.values()].slice(0, 8);
  box.innerHTML = found.length
    ? `<div class="search-list">${found.map((p) => `<button class="visit" type="button" data-pick="${esc(JSON.stringify(p))}"><span class="visit-name">${esc(p.name)}<small>${esc(whoLine(p))}</small></span><span class="muted">last seen ${formatDate(p.last)}</span></button>`).join('')}</div>`
    : '<p class="empty">No patient found.</p>';
}

function medLine(m) {
  return [m.drug, formatDose(m), formatFrequency(m), formatDuration(m), m.instructions].filter((x) => x && x !== '—').join(' · ');
}

/**
 * Past records for a patient: earlier prescriptions shown like small prescriptions; if there are none,
 * the patient's earlier intakes (complaints, vitals); otherwise "new patient".
 */
function historyHTML(patient, opts) {
  const h = patientHistory(patient, state.visits, state.appointments, opts);
  if (h.isNew) return '<p class="hist-new">🆕 New patient: no earlier prescriptions or visits on record.</p>';
  if (h.prescriptions.length) {
    return `<div class="hist">${h.prescriptions.slice(0, 3).map((v) => `
      <article class="hist-rx">
        <header><span class="rx-mini">℞</span> <strong>${formatDate(v.confirmedAt)}</strong>${v.diagnosis ? ` · ${esc(v.diagnosis)}` : ''}
          <button class="btn btn-ghost btn-xs" type="button" data-open-visit="${esc(v.id)}">Open</button></header>
        ${complaintsOf(v) ? `<p><span class="rx-label">Complaints</span>${esc(complaintsOf(v))}</p>` : ''}
        ${vitalsOf(v) ? `<p><span class="rx-label">Vitals</span>${esc(vitalsOf(v))}</p>` : ''}
        <ul class="hist-meds">${(v.medications || []).map((m) => `<li>${esc(medLine(m))}</li>`).join('') || '<li class="muted">No medicines</li>'}</ul>
        ${(v.advice || []).length ? `<p><span class="rx-label">Advice</span>${esc(v.advice.join('; '))}</p>` : ''}
        ${state.role === 'doctor' && v.notes ? `<p class="hist-note"><span class="rx-label">Notes</span>${esc(v.notes)}</p>` : ''}
      </article>`).join('')}
      ${h.prescriptions.length > 3 ? `<p class="muted small">${h.prescriptions.length - 3} older prescription(s) not shown.</p>` : ''}</div>`;
  }
  return `<div class="hist"><p class="muted small">No prescription saved yet for this patient. Earlier visits:</p>${h.intakes.slice(0, 3).map((a) => `
    <article class="hist-intake">
      <header><strong>${formatDate(a.createdAt)} ${timeOf(a.createdAt)}</strong> · Token ${a.token} · ${esc(a.status)}</header>
      ${complaintsOf(a) ? `<p><span class="rx-label">Complaints</span>${esc(complaintsOf(a))}</p>` : ''}
      ${vitalsOf(a) ? `<p><span class="rx-label">Vitals</span>${esc(vitalsOf(a))}</p>` : ''}
      ${a.notes ? `<p><span class="rx-label">Notes</span>${esc(a.notes)}</p>` : ''}
    </article>`).join('')}</div>`;
}

// ---------- starting work ----------
function startIntake() {
  state.flow = 'intake';
  state.transcript = '';
  state.draft = null;
  state.appendMode = false;
  show('capture');
}

// The doctor opens a patient from the queue: the nurse's intake is already filled in.
async function startConsult(appt) {
  if (state.draft?.appointmentId === appt.id) { show('review'); return; }
  const d = emptyRecord();
  d.patient = { ...d.patient, ...appt.patient };
  d.complaints = JSON.parse(JSON.stringify(appt.complaints || []));
  d.findings = [...(appt.findings || [])];
  d.notes = appt.notes ? `Nurse: ${appt.notes}` : '';
  state.draft = {
    ...d, id: newId(), kind: 'consult', appointmentId: appt.id, token: appt.token,
    // The nurse's intake words travel with the patient, so an allergy she heard reaches the doctor's safety checks.
    transcript: appt.transcript ? `Nurse intake: ${appt.transcript}` : '', language: state.language, intakeLanguage: appt.language || '', source: 'rules', createdAt: Date.now(), status: 'draft',
  };
  state.flow = 'consult';
  state.appendMode = false;
  show('review');
  updateAppointment(appt.id, { status: 'with-doctor' }).then(() => refreshClinic()).catch(() => {});
}

function startNew() {
  state.flow = 'consult';
  state.transcript = '';
  state.draft = null;
  state.appendMode = false;
  show('capture');
}

// ---------- capture ----------
function renderCapture() {
  const sr = micAvailable();
  const adding = Boolean(state.appendMode && state.draft);
  const intake = (adding ? state.draft.kind : state.flow) === 'intake';
  const samples = intake ? INTAKE_SAMPLES : SAMPLES;
  const addingText = intake
    ? 'Say or type only what is new (a complaint, a vital, a note) and it will be merged in.'
    : state.draft?.appointmentId && !state.draft.medications.length
      ? 'Dictate the prescription: diagnosis, each medicine with dose, how often and for how long, advice and review. The nurse\'s intake is kept.'
      : 'Say or type only what is new (another medicine, a complaint, advice, a change) and it will be merged in. Nothing already there is removed.';
  $('#view-capture').innerHTML = `
    ${adding ? `<div class="banner banner-info">➕ <strong>${esc(state.draft.patient?.name || 'This patient')}</strong>: ${addingText}</div>` : ''}
    ${!adding && intake ? '<div class="banner banner-info">👩‍⚕️ <strong>Patient intake.</strong> Say the name, age, sex, mobile number, complaints with how long, and vitals (BP, temperature, pulse, sugar, SpO2, weight).</div>' : ''}
    <div class="capture-grid">
      <div class="card mic-card">
        <label class="field-inline" for="lang">Language
          <select id="lang">${LANGS.map((l) => `<option value="${l.code}" ${l.code === state.language ? 'selected' : ''}>${l.label}</option>`).join('')}</select>
        </label>
        ${engineSwitchHtml()}
        <button id="btn-mic" class="mic" type="button" aria-pressed="false" aria-label="Start dictation" ${sr ? '' : 'disabled'}>${MIC_ICON}</button>
        <p id="mic-status" class="mic-status">${sr ? 'Tap the mic, or hold <kbd>Space</kbd>, and speak the consultation.' : 'The live mic needs Chrome or Edge. You can still dictate into the box with Wispr Flow, or type.'}</p>
        <button id="btn-flow" class="btn btn-flow" type="button" aria-pressed="${state.settings.flowMode ? 'true' : 'false'}">⌨ ${state.settings.flowMode ? 'Wispr Flow is on' : 'Dictate with Wispr Flow'}</button>
        <p id="flow-status" class="small flow-status"${state.settings.flowMode ? '' : ' hidden'}>${FLOW_HELP}</p>
        ${SERVER_SPEECH[state.config.serverSpeech] ? `<button id="btn-server-rec" class="btn btn-flow" type="button" aria-pressed="false">🎙 Record with ${SERVER_SPEECH[state.config.serverSpeech]}</button>` : ''}
        <button id="btn-ondevice" class="btn btn-ghost btn-sm" type="button" hidden>⬇ Download on-device speech for this language</button>
        <p id="interim" class="interim"></p>
      </div>
      <div class="card">
        <label for="transcript" class="label">${intake ? 'Patient intake' : 'Consultation'} <span class="muted">(or dictate here with Wispr Flow, or type)</span></label>
        <textarea id="transcript" rows="7" spellcheck="false" placeholder="${intake
          ? 'e.g. Patient Ravi Kumar, 35, male, mobile 98765 43210, fever for two days, BP 130/80, temperature 101, pulse 92, weight 68 kg.'
          : 'e.g. Patient Rajesh, 42, fever and dry cough for three days; prescribe Azithromycin 500 mg once daily for five days, Paracetamol 650 mg SOS, review in four days.'}">${esc(state.transcript)}</textarea>
        <div class="samples" ${adding ? 'hidden' : ''}><span class="muted">Try a sample:</span>${samples.map((s, i) => `<button class="chip chip-btn" type="button" data-sample="${i}">${esc(s.label)}</button>`).join('')}</div>
        <div class="actions">
          <button class="btn btn-ghost" id="btn-cancel" type="button">${adding ? '← Back to review' : 'Cancel'}</button>
          <button class="btn btn-primary" id="btn-extract" type="button">${adding ? 'Add to record →' : 'Structure it →'}</button>
        </div>
        <p class="hint muted">${intake
          ? 'Tip: name, age, sex, mobile number, then complaints and how long, then BP, temperature, pulse, sugar, SpO2 and weight.'
          : 'Tip: say the patient\'s name and age, then the complaints, then each medicine with its dose, how often and for how long, then when to review.'}</p>
      </div>
    </div>`;
  $('#lang').onchange = (e) => { state.language = e.target.value; refreshSpeechStatus(); };
  $('#btn-mic').onclick = () => (state.listener ? stopListening() : startListening());
  $('#btn-ondevice').onclick = async (e) => {
    e.target.disabled = true;
    e.target.textContent = 'Downloading… (keep this tab open)';
    const ok = await installOnDevice(state.language);
    toast(ok ? 'On-device speech is ready: audio now stays on this device.' : 'Could not download on-device speech. You can still type or use Wispr Flow.', ok ? 'ok' : 'warn');
    await refreshSpeechStatus();
  };
  $('#transcript').oninput = (e) => { state.transcript = e.target.value; if (state.settings.flowMode) flowTyped(e.target); };
  $('#btn-flow').onclick = () => setFlowMode(!state.settings.flowMode);
  const srv = $('#btn-server-rec');
  if (srv) srv.onclick = () => toggleServerRecording(srv);
  if (state.settings.flowMode && !state.transcript) setTimeout(() => $('#transcript')?.focus(), 0);
  $('#btn-cancel').onclick = () => {
    state.transcript = '';
    if (adding) { state.appendMode = false; show('review'); } else show('home');
  };
  $('#btn-extract').onclick = runExtraction;
  $$('[data-sample]').forEach((b) => {
    b.onclick = () => {
      const s = samples[Number(b.dataset.sample)];
      state.transcript = s.text;
      state.language = s.lang;
      $('#transcript').value = s.text;
      $('#lang').value = s.lang;
    };
  });
  updateMicUI();
}

function updateMicUI() {
  const btn = $('#btn-mic');
  if (!btn) return;
  const mode = speechMode();
  btn.disabled = mode === 'off';
  const dl = $('#btn-ondevice');
  if (dl) dl.hidden = !['downloadable', 'downloading'].includes(state.speech.status);
  btn.classList.toggle('is-on', state.listening);
  btn.setAttribute('aria-pressed', String(state.listening));
  btn.setAttribute('aria-label', state.listening ? 'Stop dictation' : 'Start dictation');
  const status = $('#mic-status');
  if (status) {
    const where = mode === 'local' ? ' <span class="chip chip-ok">on-device</span>' : mode === 'cloud' ? ' <span class="chip chip-warn">browser cloud speech</span>'
      : mode === 'server' ? ` <span class="chip chip-ok">${esc(SERVER_SPEECH[state.config.serverSpeech] || 'server speech')}</span>` : '';
    status.innerHTML = mode === 'off'
      ? (recognitionSupported()
        ? 'On-device speech is not available for this language here, and cloud speech is off in Settings. Type, or dictate into the box with Wispr Flow.'
        : 'The live mic needs Chrome or Edge. You can still dictate into the box with Wispr Flow, or type.')
      : state.listening
        ? `<strong>Listening…</strong>${where} Tap again (or release <kbd>Space</kbd>) when you are done.`
        : `Tap the mic, or hold <kbd>Space</kbd>, and speak the consultation.${where}`;
  }
}

function startListening() {
  if (state.listener || !micAvailable()) return;
  stopWake(); // hands-free: never two recognitions at once
  stopSpeaking();
  state.stopRequested = false;
  state.silentStop = false;
  // Hands-free: "done" at the end of what was said, or a pause after it, ends the dictation by itself.
  // When the browser ends the session on its own, the hands-free tick starts listening again (same dictation).
  if (handsFreeOn() && !state.hf.dictation) state.hf.dictation = { heard: false, auto: false, startedAt: Date.now() };
  const dict = state.hf.dictation;
  const hfActive = () => Boolean(dict) && state.hf.dictation === dict && handsFreeOn();
  let silence = null;
  let ending = false;
  const endDictation = () => {
    if (ending || !hfActive()) return;
    ending = true;
    dict.auto = true;
    clearTimeout(silence);
    stopListening();
  };
  const armSilence = (ms = HF_SILENCE_MS) => { clearTimeout(silence); silence = setTimeout(endDictation, ms); };
  state.listener = new Listener({
    lang: state.language,
    continuous: true,
    processLocally: speechMode() === 'local',
    onStart: () => {
      state.listening = true;
      updateMicUI();
      if (hfActive() && !ending) armSilence(dict.heard ? HF_SILENCE_MS : Math.max(0, dict.startedAt + HF_NOTHING_SAID_MS - Date.now()));
    },
    onInterim: (t) => {
      state.pendingInterim = t || '';
      const el = $('#interim');
      if (el) el.textContent = t;
      if (t && hfActive() && dict.heard && !ending) armSilence(); // still talking
    },
    onFinal: (t) => {
      state.pendingInterim = '';
      const ta = $('#transcript');
      const before = (ta ? ta.value : state.transcript).trim();
      let next = `${before} ${t.trim()}`.trim();
      let ended = false;
      if (serverListening() && t.trim()) state.serverDictated = serverDictatedKey();
      if (hfActive()) {
        state.hf.lastActivity = Date.now();
        // A finished phrase follows a pause: "ho gaya" said on its own after one ends the dictation.
        const end = stripEndPhrase(next, { pauseAt: before ? before.length + 1 : 0 });
        if (end.ended) { next = end.text; ended = true; } else dict.heard = true;
      }
      state.transcript = next;
      if (ta) ta.value = next;
      const el = $('#interim');
      if (el) el.textContent = '';
      if (ended) endDictation();
      else if (hfActive() && !ending) armSilence();
    },
    onEnd: () => {
      clearTimeout(silence);
      const manual = state.stopRequested;
      const silent = state.silentStop;
      let pauseAt = 0;
      // Words still "in progress" when the mic was stopped are kept, not lost.
      if (state.pendingInterim) {
        const ta = $('#transcript');
        const before = (ta ? ta.value : state.transcript).trim();
        if (before) pauseAt = before.length + 1;
        state.transcript = `${before} ${state.pendingInterim.trim()}`.trim();
        if (ta) ta.value = state.transcript;
        state.pendingInterim = '';
        const el = $('#interim');
        if (el) el.textContent = '';
      }
      const hfSession = Boolean(dict) && state.hf.dictation === dict;
      let finished = manual;
      if (hfSession && !silent) {
        const end = stripEndPhrase(state.transcript, { pauseAt }); // "done" may have been among the last words
        if (end.ended) {
          state.transcript = end.text;
          const ta = $('#transcript');
          if (ta) ta.value = end.text;
          finished = true;
          dict.auto = true;
        }
      }
      state.listening = false;
      state.listener = null;
      state.stopRequested = false;
      state.silentStop = false;
      updateMicUI();
      if (hfSession && (finished || silent || state.view !== 'capture' || !handsFreeOn())) state.hf.dictation = null;
      if (finished && state.view === 'capture' && state.transcript.trim()) runExtraction();
      else if (finished && hfSession && dict.auto && state.view === 'capture') nothingDictated();
    },
    onError: (code) => {
      toast(speechErrorMessage(code), 'warn');
      if (dict && HF_FATAL.has(code)) { state.hf.dictation = null; handsFreeFatal(code); }
    },
  });
  if (!state.listener.start()) {
    state.listener = null;
    if (dict && state.hf.dictation === dict) state.hf.dictation = null;
    toast('Could not start the microphone.', 'warn');
  }
}

// Works even if the mic has not reported "started" yet (a quick Space tap), so it never stays on.
function stopListening(silent = false) {
  if (!state.listener) return;
  state.stopRequested = !silent;
  state.silentStop = silent;
  state.listener.stop();
}

async function extract(text, opts = {}) {
  const local = parseTranscript(text, opts);
  if (!state.config.llmEnabled) return { record: local, source: 'rules' };
  try {
    const res = await fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript: text, today: localDate() }),
      signal: AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined,
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      // Only the doctor confirms safety warnings: an AI record never carries acknowledgements.
      if (data?.record && typeof data.record === 'object') return { record: { ...sanitizeRecord(data.record), acknowledged: [] }, source: 'ai' };
      return { record: local, source: 'rules', note: 'AI returned no record: used the on-device parser.' };
    }
    const err = await res.json().catch(() => ({}));
    const note = err.error === 'key_not_set' ? 'AI key not set: used the on-device parser.' : 'AI extraction unavailable: used the on-device parser.';
    return { record: local, source: 'rules', note };
  } catch {
    return { record: local, source: 'rules', note: 'AI extraction unavailable: used the on-device parser.' };
  }
}

async function runExtraction() {
  if (state.extracting) return;
  const ta = $('#transcript');
  const text = (ta ? ta.value : state.transcript).trim();
  if (!text) { toast('Say or type the consultation first.', 'warn'); return; }
  state.transcript = text;
  const btn = $('#btn-extract');
  if (btn) { btn.disabled = true; btn.textContent = 'Structuring…'; }
  state.extracting = true;
  const intake = state.appendMode && state.draft ? state.draft.kind === 'intake' : state.flow === 'intake';
  const { record, source, note } = await extract(text, { expectName: !(state.appendMode && state.draft?.patient?.name), intake }).finally(() => { state.extracting = false; });
  if (state.serverDictated) record.dictatedWith = state.serverDictated;
  else if (state.settings.flowMode) record.dictatedWith = 'wispr-flow';
  state.serverDictated = null;
  if (state.view !== 'capture') return; // the doctor moved on while this was running
  if (state.appendMode && state.draft) {
    const prev = state.draft;
    const extra = prev.kind === 'intake' ? { ...record, medications: [], diagnosis: '', advice: [], followUpDays: null } : record;
    state.draft = { ...prev, ...mergeRecords(prev, extra), transcript: prev.transcript ? `${prev.transcript}\n+ ${text}` : text };
    state.appendMode = false;
    state.transcript = '';
    if (note) toast(note, 'info');
    show('review');
    toast('Added to the record. Check the highlighted fields.', 'ok');
    if ((state.settings.autoReadBack || handsFreeOn()) && synthesisSupported()) readBack();
    return;
  }
  const kind = state.flow === 'intake' ? 'intake' : 'consult';
  // The nurse records the patient and vitals; medicines are the doctor's to prescribe.
  const extracted = kind === 'intake' ? { ...record, medications: [], diagnosis: '', advice: [], followUpDays: null } : record;
  state.draft = { ...extracted, id: newId(), kind, transcript: text, language: state.language, source, createdAt: Date.now(), status: 'draft' };
  if (note) toast(note, 'info');
  show('review');
  if ((state.settings.autoReadBack || handsFreeOn()) && synthesisSupported()) readBack(); // hands-free: always
}

// ---------- review ----------
function blankMedication() {
  return { drug: '', spoken: '', strength: null, unit: '', unitAssumed: false, frequency: '', asNeeded: false, durationDays: null, ongoing: false, instructions: '' };
}

function followUpLabel(d) {
  return Number(d.followUpDays) > 0 ? `on ${formatDate(addDays(Date.now(), d.followUpDays))}` : 'no review date';
}

function complaintRow(c, i) {
  return `<div class="complaint-row">
      <input data-path="complaints.${i}.symptom" value="${esc(c.symptom)}" placeholder="Symptom" aria-label="Complaint ${i + 1}">
      <input data-path="complaints.${i}.durationDays" type="number" min="0" value="${c.durationDays ?? ''}" placeholder="days" aria-label="Days">
      <span class="muted">days</span>
      <button type="button" class="icon-btn" data-remove-complaint="${i}" aria-label="Remove complaint">✕</button>
    </div>`;
}

function medRow(m, i) {
  const freqs = ['', ...FREQUENCIES];
  if (m.frequency && !freqs.includes(m.frequency)) freqs.push(m.frequency);
  const units = ['', ...UNITS];
  if (m.unit && !units.includes(m.unit)) units.push(m.unit);
  const spoken = m.spoken && m.spoken.toLowerCase() !== String(m.drug).toLowerCase() ? `<small class="said-as">said “${esc(m.spoken)}”</small>` : '';
  const focus = focusIndex(state.draft) === i;
  return `<div class="med-card${focus ? ' is-focus' : ''}" data-med-card="${i}">
      <span class="med-num" aria-hidden="true">${i + 1}</span>
      <button type="button" class="mic-btn med-mic" data-mic="med:${i}" aria-label="Speak the details of ${esc(m.drug || `medicine ${i + 1}`)}" title="Speak this medicine: dose, how often, how long, instructions">🎙</button>
      <div class="med-grid">
        <label class="f">Medicine<input class="w-drug" data-path="medications.${i}.drug" value="${esc(m.drug)}" placeholder="Medicine name">${spoken}</label>
        <div class="f"><span>Strength</span><div class="inline nowrap">
          <input class="w-num" type="number" step="any" min="0" data-path="medications.${i}.strength" value="${m.strength ?? ''}" aria-label="Strength of medicine ${i + 1}">
          <select data-path="medications.${i}.unit" aria-label="Unit">${units.map((u) => `<option value="${esc(u)}" ${u === m.unit ? 'selected' : ''}>${esc(u) || 'unit'}</option>`).join('')}</select>
        </div></div>
        <label class="f">How often<select data-path="medications.${i}.frequency">${freqs.map((f) => `<option value="${esc(f)}" ${f === m.frequency ? 'selected' : ''}>${esc(f) || 'choose…'}</option>`).join('')}</select></label>
        <div class="f"><span>Duration</span><div class="inline">
          <input class="w-num" type="number" min="0" data-path="medications.${i}.durationDays" value="${m.durationDays ?? ''}" aria-label="Duration of medicine ${i + 1} in days" ${m.ongoing ? 'disabled' : ''}><span class="muted">days</span>
          <label class="tick"><input type="checkbox" data-path="medications.${i}.ongoing" ${m.ongoing ? 'checked' : ''}> continue</label>
          <label class="tick"><input type="checkbox" data-path="medications.${i}.asNeeded" ${m.asNeeded ? 'checked' : ''}> SOS</label>
        </div></div>
        <label class="f f-wide">Instructions<input data-path="medications.${i}.instructions" value="${esc(m.instructions)}" placeholder="e.g. after food"></label>
      </div>
      <button type="button" class="icon-btn med-remove" data-remove-med="${i}" aria-label="Remove ${esc(m.drug || 'medicine')}">✕</button>
    </div>`;
}

const micBtn = (target, label) => (micAvailable()
  ? `<button type="button" class="mic-btn" data-mic="${target}" aria-label="${esc(label)}" title="${esc(label)}">🎙</button>` : '');

/** The medicine being worked on: the last one added, named or tapped. Details said alone go here. */
function focusIndex(d) {
  if (!d || !d.medications?.length) return -1;
  return Number.isInteger(d.focusMed) && d.medications[d.focusMed] ? d.focusMed : d.medications.length - 1;
}
function setFocus(i) {
  const d = state.draft;
  if (!d || !d.medications[i]) return;
  d.focusMed = i;
  $$('[data-med-card]').forEach((c) => c.classList.toggle('is-focus', Number(c.dataset.medCard) === i));
}

// Apply medicine details (only the ones that were said) to medicine i.
function applyMedAttrs(i, a) {
  const d = state.draft;
  const m = d.medications[i];
  if (!m) return '';
  if (a.strength != null) { m.strength = a.strength; if (a.unit) { m.unit = a.unit; m.unitAssumed = false; } }
  if (a.frequency) m.frequency = a.frequency;
  if (a.asNeeded) { m.asNeeded = true; if (!m.frequency && !a.frequency) m.frequency = 'as needed (SOS)'; }
  if (a.durationDays != null) { m.durationDays = a.durationDays; m.ongoing = false; }
  if (a.ongoing) { m.ongoing = true; m.durationDays = null; }
  if (a.instructions) {
    const parts = (m.instructions ? m.instructions.split(', ') : []);
    for (const x of a.instructions.split(', ')) if (!parts.includes(x)) parts.push(x);
    m.instructions = parts.join(', ');
  }
  if (a.strength != null && !a.unit) applyUnitAssumptions(d);
  setFocus(i);
  return `${m.drug || `Medicine ${i + 1}`}: ${medLine(m)}`;
}

// ---------- speaking into one field (the 🎙 buttons in the form) ----------
// The target is explicit, so nothing is guessed: any language, no command words needed.
const FIELD_NAMES = { diagnosis: 'Diagnosis', advice: 'Advice', notes: 'Notes', findings: 'Vitals', complaints: 'Complaints' };
function fieldDictation(target, btn) {
  if (state.field?.listener) { state.field.listener.stop(); return; } // tap again = done
  if (!micAvailable() || !state.draft) return;
  stopCommandListening();
  stopSpeaking();
  const name = target.startsWith('med:') ? (state.draft.medications[Number(target.slice(4))]?.drug || 'Medicine') : FIELD_NAMES[target];
  if (target.startsWith('med:')) setFocus(Number(target.slice(4)));
  let heard = '';
  let interim = '';
  let silence;
  const stopAfter = (ms) => { clearTimeout(silence); silence = setTimeout(() => listener.stop(), ms); };
  const listener = new Listener({
    lang: state.language,
    processLocally: speechMode() === 'local',
    continuous: true,
    onStart: () => { setCommandStatus(`🎙 ${name}: speak now, tap 🎙 again when done`); btn?.classList.add('is-on'); stopAfter(15000); },
    onInterim: (t) => { interim = t || ''; if (t) { setCommandStatus(`🎙 ${name}: “${`${heard} ${interim}`.trim()}”`); stopAfter(3500); } },
    onFinal: (t) => { heard = `${heard} ${t}`.trim(); interim = ''; setCommandStatus(`🎙 ${name}: “${heard}”`); stopAfter(afterPhraseMs()); },
    onEnd: () => {
      clearTimeout(silence);
      state.field = null;
      $$('.mic-btn.is-on').forEach((b) => b.classList.remove('is-on'));
      const text = `${heard} ${interim}`.trim();
      if (!text) { setCommandStatus(`Nothing heard for ${name}.`); return; }
      const reply = applyFieldSpeech(target, text);
      if (reply == null) { setCommandStatus(`Not understood for ${name}: “${text}”`); return; }
      renderReview();
      setCommandStatus(`✓ ${reply}`);
      persistDraft();
    },
    onError: (code) => { if (code !== 'no-speech' && code !== 'aborted') toast(speechErrorMessage(code), 'warn'); },
  });
  state.field = { listener };
  if (!listener.start()) { state.field = null; toast('Could not start the microphone.', 'warn'); }
}

function applyFieldSpeech(target, raw) {
  const d = state.draft;
  const own = raw.trim();
  if (target === 'advice') {
    const words = adviceWords(own) || own;
    d.advice.push(words.charAt(0).toUpperCase() + words.slice(1));
    return `Advice: ${words}`;
  }
  if (target === 'notes') { d.notes = d.notes ? `${d.notes}\n${own}` : own; return `Note: ${own}`; }
  if (target === 'diagnosis') {
    const dx = parseTranscript(`diagnosis ${normalizeText(own)}`, { expectName: false }).diagnosis || own;
    d.diagnosis = dx;
    return `Diagnosis: ${dx}`;
  }
  if (target === 'findings' || target === 'complaints') {
    const extra = parseTranscript(own, { expectName: false });
    if (target === 'complaints' && !extra.complaints.length) extra.complaints = complaintsFrom(own); // kept in the words said
    const add = { ...extra, medications: [], diagnosis: '', advice: [], followUpDays: null, patient: {}, notes: '' };
    if (target === 'findings') add.complaints = []; else add.findings = [];
    const got = target === 'findings' ? extra.findings : extra.complaints.map((c) => c.symptom);
    if (!got.length) {
      if (target !== 'findings') return null;
      d.findings = [...d.findings, own]; // a vital the parser does not know: keep the words
      return `Vitals: ${own}`;
    }
    const merged = mergeRecords(d, add);
    if (target === 'findings') d.findings = merged.findings; else d.complaints = merged.complaints;
    return `${FIELD_NAMES[target]}: ${got.join(', ')}`;
  }
  if (target.startsWith('med:')) {
    const i = Number(target.slice(4));
    const m = d.medications[i];
    if (!m) return null;
    const named = parseTranscript(own, { expectName: false }).medications[0];
    if (named && (!m.drug || named.drug.toLowerCase() !== m.drug.toLowerCase())) { m.drug = named.drug; m.spoken = named.spoken; }
    const a = parseMedAttributes(own);
    if (!Object.keys(a).length && !named) return null;
    return applyMedAttrs(i, a);
  }
  return null;
}

function renderReview() {
  const d = state.draft;
  if (!d) { show('home'); return; }
  d.notes = d.notes || '';
  d.patient.phone = d.patient.phone || '';
  persistDraft();
  const sr = micAvailable();
  const intake = d.kind === 'intake';
  const consultFromQueue = Boolean(d.appointmentId);
  const needsDictation = !intake && !d.medications.length && !d.transcript;
  const head = intake
    ? '<h1>Check the intake</h1><p class="muted">Correct anything, then send it to the doctor. Nothing is sent until you say “Send” or tap the button.</p>'
    : d.editingId
      ? '<h1>Edit saved prescription</h1><p class="muted">Change or add anything, then confirm to update it. Discard keeps the saved version.</p>'
      : consultFromQueue
        ? `<h1>Consultation · Token ${esc(d.token ?? '')} <button class="btn btn-ghost btn-sm" id="btn-recall" type="button" title="The waiting room hears the token again">📢 Call again</button></h1><p class="muted">The nurse's intake and the patient's history are below. Dictate the prescription, then say “save”: the nurse prints it.</p>`
        : '<h1>Review before saving</h1><p class="muted">Check anything highlighted. Nothing is saved until you confirm.</p>';
  const h = patientHistory(d.patient, state.visits, state.appointments, { excludeAppointmentId: d.appointmentId, excludeVisitId: d.editingId, current: d });
  const suggestions = !intake && h.suggestions.length ? `
    <div class="suggest">
      <span class="muted small">From the last prescription (${formatDate(h.prescriptions[0].confirmedAt)}):</span>
      ${h.suggestions.map((m, i) => `<button type="button" class="chip chip-btn" data-suggest="${i}">➕ ${esc(medLine(m))}</button>`).join('')}
      ${h.suggestions.length > 1 ? '<button type="button" class="chip chip-btn chip-strong" data-suggest="all">➕ Same as last time</button>' : ''}
    </div>` : '';
  const commands = intake
    ? ['Vitals: “BP 120 by 80”, “temperature 101”, “weight 60 kg”', 'Complaints: “cough for 3 days”', '“Note: allergic to penicillin”', '“Clear phone” · “Clear age” · “Clear BP” (then say it again)', '“Send” (to the doctor) · “Read back” · “Discard”', 'Say several things at once, then “send”']
    : ['Say the whole prescription, then “save”', '“Save” · “Send to nurse”', '“Same as last time”', '“Diagnosis viral fever” · “BP 120 by 80”', '“Amoxicillin for 5 days”', '“Change Paracetamol to 500 mg”', '“Add Cetirizine 10 mg at night for 5 days”', '“Remove Cetirizine”', '“Clear” (the last medicine) · “Clear advice”', '“Yes” (keep a flagged medicine)', '“Use suggested dose” (child dose)', '“Note: recheck BP next visit”', '“Advice: drink plenty of water” (or say “Advice”, then the words)', '“Review in 1 week”', '“Read back” · “Discard”'];
  $('#view-review').innerHTML = `
    <div class="review-head">
      <div>${head}</div>
      <span class="badge ${d.source === 'ai' ? 'badge-ai' : 'badge-local'}">${d.source === 'ai' ? '🧠 Extracted by AI model' : '🧠 Extracted on this device'}</span>
    </div>
    <div class="review-grid">
      <aside class="side">
        <div class="card transcript-card">
          <h2>${intake ? 'What was said' : 'Dictation'}</h2>
          ${d.transcript ? `<blockquote class="said">${esc(d.transcript)}</blockquote>` : '<p class="muted">Nothing dictated yet.</p>'}
          <div class="said-actions">
            <button class="btn ${needsDictation ? 'btn-primary btn-lg' : 'btn-primary btn-sm'}" id="btn-addmore" type="button">${needsDictation ? '🎙 Dictate prescription' : '➕ Add more (speak or type)'}</button>
            ${d.transcript ? '<button class="btn btn-ghost btn-sm" id="btn-back" type="button">← Edit transcript</button>' : ''}
          </div>
          <div class="voice-help">
            <h3>Voice commands</h3>
            <ul>${commands.map((c) => `<li>${c}</li>`).join('')}</ul>
          </div>
        </div>
        <div class="card history-card">
          <h2>Patient history</h2>
          ${historyHTML(d.patient, { excludeAppointmentId: d.appointmentId, excludeVisitId: d.editingId })}
        </div>
      </aside>
      <form class="card record" id="record-form" autocomplete="off" novalidate>
        <div id="issues" class="issues"></div>
        <fieldset>
          <legend>Patient</legend>
          <div class="row">
            <label class="f f-grow">Name<input data-path="patient.name" value="${esc(d.patient.name)}" placeholder="Patient name"></label>
            ${ageInputs(d.patient.age)}
            <label class="f f-sex">Sex<select data-path="patient.sex">${['', 'Male', 'Female', 'Other'].map((x) => `<option value="${x}" ${x === d.patient.sex ? 'selected' : ''}>${x || '—'}</option>`).join('')}</select></label>
            <label class="f f-phone">Mobile<input data-path="patient.phone" type="tel" inputmode="numeric" value="${esc(d.patient.phone)}" placeholder="10 digits"></label>
          </div>
        </fieldset>
        <fieldset>
          <legend>Complaints ${micBtn('complaints', 'Speak complaints, e.g. cough for 3 days')}</legend>
          ${d.complaints.map(complaintRow).join('')}
          <button type="button" class="btn btn-ghost btn-sm" data-add="complaint">+ Add complaint</button>
        </fieldset>
        <fieldset>
          <legend>${intake ? 'Vitals' : 'Vitals, findings and diagnosis'}</legend>
          <div class="row">
            <label class="f f-grow"><span class="lbl">${intake ? 'Vitals' : 'Vitals and findings'} ${micBtn('findings', 'Speak vitals, e.g. BP 120 by 80, temperature 101')}</span><input data-path="findingsText" value="${esc(d.findings.join(', '))}" placeholder="e.g. BP 130/80 mmHg, Temperature 101°F, Pulse 92/min, Weight 68 kg"></label>
            ${intake ? '' : `<label class="f f-grow"><span class="lbl">Diagnosis ${micBtn('diagnosis', 'Speak the diagnosis')}</span><input data-path="diagnosis" value="${esc(d.diagnosis)}" placeholder="Optional"></label>`}
          </div>
        </fieldset>
        ${intake ? '' : `
        <fieldset>
          <legend>Medicines</legend>
          ${suggestions}
          <div class="meds">${d.medications.map(medRow).join('') || '<p class="empty">No medicines yet. Dictate them, add one, or say “Add Paracetamol 650 mg SOS”.</p>'}</div>
          <button type="button" class="btn btn-ghost btn-sm" data-add="med">+ Add medicine</button>
        </fieldset>
        <fieldset>
          <legend>Advice and follow-up</legend>
          <div class="row">
            <label class="f f-grow"><span class="lbl">Advice ${micBtn('advice', 'Speak advice for the patient (kept in your words)')}</span><textarea data-path="adviceText" rows="2" placeholder="One item per line">${esc(d.advice.join('\n'))}</textarea></label>
            <label class="f f-follow">Review in (days)<input data-path="followUpDays" type="number" min="0" value="${d.followUpDays ?? ''}"><small id="followup-date" class="muted">${followUpLabel(d)}</small></label>
          </div>
        </fieldset>`}
        <fieldset>
          <legend>${intake ? 'Nurse notes' : 'Notes'} ${micBtn('notes', 'Speak a note (kept in your words)')} <span class="muted small">(${intake ? 'shown to the doctor' : 'for the clinic record, not printed'})</span></legend>
          <textarea data-path="notes" rows="2" placeholder="${intake ? 'e.g. Allergic to penicillin. Came with a relative.' : 'e.g. Recheck BP next visit. Counselled on diet.'}">${esc(d.notes)}</textarea>
        </fieldset>
      </form>
    </div>
    <div class="review-actions">
      <div class="voice-bar">
        <select id="rv-lang" aria-label="Language you will speak">${LANGS.map((l) => `<option value="${l.code}" ${l.code === state.language ? 'selected' : ''}>${l.label}</option>`).join('')}</select>
        <button class="btn btn-voice" id="btn-voicecmd" type="button" aria-pressed="false" ${sr ? '' : 'disabled title="Needs Chrome or Edge"'}>🎙 Speak</button>
        <span id="cmd-status" class="cmd-status" aria-live="polite">${sr ? 'Tap Speak (or hold Space): add, change, or say “save”.' : ''}</span>
        <input id="flow-cmd" class="flow-cmd" type="text" autocomplete="off" placeholder="${state.settings.flowMode ? 'Wispr Flow a command here' : 'Or type a command'}, e.g. change it to Olvance" aria-label="Command, dictated with Wispr Flow or typed">
      </div>
      <button class="btn" id="btn-readback" type="button" ${synthesisSupported() ? '' : 'disabled'}>🔊 Read back</button>
      <button class="btn btn-danger-ghost" id="btn-discard" type="button">Discard</button>
      ${intake
        ? '<button class="btn btn-success" id="btn-confirm" type="button">📨 Send to doctor</button>'
        : `<button class="btn btn-success" id="btn-confirm" type="button">${d.editingId ? '✓ Save changes' : '✓ Save &amp; send to nurse'}</button>`}
    </div>`;
  bindReview();
  $('#issues')?.addEventListener('click', (e) => {
    const use = e.target.closest('[data-use-dose]');
    if (use) {
      const [i, strength] = use.dataset.useDose.split(':').map(Number);
      const reply = useSuggestedDose(i, strength);
      if (reply) { renderReview(); toast(`✓ ${reply}`, 'ok'); }
      return;
    }
    const b = e.target.closest('[data-ack]');
    if (!b) return;
    acknowledge([b.dataset.ack]);
    updateIssues();
  });
  updateIssues();
  updateCommandButton();
  $$('[data-suggest]').forEach((b) => {
    b.onclick = () => addSuggestions(b.dataset.suggest === 'all' ? h.suggestions : [h.suggestions[Number(b.dataset.suggest)]]);
  });
  $('.history-card')?.addEventListener('click', (e) => {
    const open = e.target.closest('[data-open-visit]');
    if (open) { state.rxId = open.dataset.openVisit; show('rx'); }
  });
}

function addSuggestions(meds) {
  const d = state.draft;
  if (!d || !meds.length) return '';
  for (const m of meds) d.medications.push({ ...JSON.parse(JSON.stringify(m)), spoken: '', heardAs: '', unitAssumed: false });
  renderReview();
  return `Added ${meds.map((m) => m.drug).join(' and ')} from the last prescription`;
}

// The nurse's intake needs only a name; everything else is a gentle warning.
function validateIntake(d) {
  const blocking = [];
  const warnings = [];
  if (!String(d.patient?.name || '').trim()) blocking.push({ field: 'patient.name', message: 'Patient name is missing', ask: 'What is the patient name?' });
  if (d.patient?.age == null || d.patient.age === '') warnings.push({ field: 'patient.age', message: 'Age not given' });
  if (d.patient?.phone && !normalizePhone(d.patient.phone)) warnings.push({ field: 'patient.phone', message: 'Mobile number should be 10 digits' });
  if (!(d.findings || []).length) warnings.push({ field: 'findings', message: 'No vitals recorded' });
  return { ok: !blocking.length, blocking, warnings };
}
const validateDraft = (d) => (d.kind === 'intake' ? validateIntake(d) : (syncAcknowledgements(d), validateRecord(d)));

// A confirmed safety warning ("Say yes to keep it") holds only for the medicine as it was when the
// doctor confirmed it. The medicines are remembered at each check; any medicine that changed since
// (drug, strength, frequency, duration, instructions) loses its confirmations and is asked again.
let ackSnapshot = { id: null, meds: [] };
function syncAcknowledgements(d) {
  if (!d || d.kind === 'intake') return;
  const meds = JSON.parse(JSON.stringify(d.medications || []));
  if (ackSnapshot.id === d.id && (d.acknowledged || []).length) {
    const kept = pruneAcknowledgements(d.acknowledged, ackSnapshot.meds, meds);
    if (kept.length !== d.acknowledged.length) {
      d.acknowledged = kept;
      if (d === state.draft) persistDraft();
    }
  }
  ackSnapshot = { id: d.id, meds };
}

// Child dose check: take the suggested strength (per tablet/dose, in mg) for medicine `i`.
function useSuggestedDose(i, strength) {
  const m = state.draft?.medications?.[i];
  if (!m || !(strength > 0)) return '';
  m.strength = strength;
  m.unit = 'mg';
  m.unitAssumed = false;
  persistDraft();
  return `${m.drug} changed to ${strength} mg (child dose)`;
}

function acknowledge(keys) {
  const d = state.draft;
  if (!d || !keys.length) return;
  d.acknowledged = [...new Set([...(d.acknowledged || []), ...keys])];
  persistDraft();
}

function setPath(obj, path, value) {
  const keys = path.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) cur = cur[/^\d+$/.test(keys[i]) ? Number(keys[i]) : keys[i]];
  cur[keys[keys.length - 1]] = value;
}

// Age: a number and a months/years choice. A baby's age (under 2, not whole years) is shown in months.
function ageInputs(age) {
  const n = age == null || age === '' ? null : Number(age);
  const days = n != null && n > 0 && n < 1 / 12;
  const months = !days && n != null && n < 2 && !Number.isInteger(n);
  const shown = n == null ? '' : days ? Math.round(n * 365) : months ? Math.round(n * 12) : n;
  return `<div class="f f-age"><label for="age-value">Age</label><div class="age-pair">
      <input id="age-value" data-path="patient.age" type="number" min="0" max="120" step="any" value="${shown}" aria-label="Age">
      <select id="age-unit" data-path="patient.age" aria-label="Age in years, months or days">
        <option value="years"${months || days ? '' : ' selected'}>years</option><option value="months"${months ? ' selected' : ''}>months</option><option value="days"${days ? ' selected' : ''}>days</option>
      </select></div></div>`;
}

function onFieldInput(e) {
  const el = e.target;
  const path = el.dataset?.path;
  if (!path || !state.draft) return;
  const d = state.draft;
  let value;
  if (el.type === 'checkbox') value = el.checked;
  else if (path === 'patient.age') {
    // Age box + months/years: stored in years (6 months = 0.5).
    const n = $('#age-value')?.value ?? '';
    const unit = $('#age-unit')?.value;
    value = n === '' ? null : unit === 'months' ? Math.round((Number(n) / 12) * 100) / 100 : unit === 'days' ? Math.round((Number(n) / 365) * 1000) / 1000 : Number(n);
  }
  else if (el.type === 'number') value = el.value === '' ? null : Number(el.value);
  else value = el.value;

  if (path === 'findingsText') d.findings = value.split(',').map((s) => s.trim()).filter(Boolean);
  else if (path === 'adviceText') d.advice = value.split('\n').map((s) => s.trim()).filter(Boolean);
  else setPath(d, path, value);
  clearUnclear(path === 'findingsText' ? 'findings' : path === 'adviceText' ? 'advice' : path);
  persistDraft();

  const m = path.match(/^medications\.(\d+)\.(\w+)$/);
  if (m) {
    const med = d.medications[Number(m[1])];
    if (m[2] === 'unit') med.unitAssumed = false;
    if (m[2] === 'drug') { med.heardAs = ''; med.spoken = ''; }
    if (m[2] === 'ongoing') {
      const dur = $(`[data-path="medications.${m[1]}.durationDays"]`);
      if (dur) dur.disabled = Boolean(value);
    }
    if (m[2] === 'asNeeded' && value && !med.frequency) {
      med.frequency = 'as needed (SOS)';
      const sel = $(`[data-path="medications.${m[1]}.frequency"]`);
      if (sel) sel.value = med.frequency;
    }
  }
  if (path === 'followUpDays') $('#followup-date').textContent = followUpLabel(d);
  updateIssues();
}

function bindReview() {
  const form = $('#record-form');
  form.addEventListener('input', onFieldInput);
  form.addEventListener('change', onFieldInput);
  form.addEventListener('submit', (e) => e.preventDefault());
  form.addEventListener('focusin', (e) => {
    const card = e.target.closest('[data-med-card]');
    if (card) setFocus(Number(card.dataset.medCard));
  });
  form.addEventListener('click', (e) => {
    const mic = e.target.closest('[data-mic]');
    if (mic) { e.preventDefault(); fieldDictation(mic.dataset.mic, mic); return; }
    const card = e.target.closest('[data-med-card]');
    if (card && !e.target.closest('[data-remove-med]')) setFocus(Number(card.dataset.medCard));
    const add = e.target.closest('[data-add]');
    if (add) {
      if (add.dataset.add === 'med') { state.draft.medications.push(blankMedication()); state.draft.focusMed = state.draft.medications.length - 1; }
      else state.draft.complaints.push({ symptom: '', durationDays: null });
      renderReview();
      const sel = add.dataset.add === 'med' ? '.w-drug' : '.complaint-row input';
      const inputs = $$(sel);
      inputs[inputs.length - 1]?.focus();
      return;
    }
    const rm = e.target.closest('[data-remove-med]');
    if (rm) { removeItem('medications', Number(rm.dataset.removeMed)); state.draft.focusMed = null; renderReview(); return; }
    const rc = e.target.closest('[data-remove-complaint]');
    if (rc) { removeItem('complaints', Number(rc.dataset.removeComplaint)); renderReview(); }
  });
  const back = $('#btn-back');
  if (back) back.onclick = () => { state.appendMode = false; state.flow = state.draft.kind === 'intake' ? 'intake' : 'consult'; state.transcript = state.draft.transcript; show('capture'); };
  $('#btn-addmore').onclick = () => { stopSpeaking(); state.appendMode = true; state.transcript = ''; show('capture'); };
  $('#btn-readback').onclick = readBack;
  const recall = $('#btn-recall');
  if (recall) recall.onclick = () => {
    updateAppointment(state.draft.appointmentId, { recall: true })
      .then(() => toast(`📢 Token ${state.draft.token} called again in the waiting room.`, 'ok'))
      .catch((err) => toast(`Could not call again: ${err.message}`, 'error'));
  };
  $('#btn-voicecmd').onclick = onSpeakButton;
  bindFlowCommand();
  $('#rv-lang').onchange = (e) => {
    state.language = e.target.value;
    refreshSpeechStatus();
    if (state.command.listener) { stopCommandListening(); listenForCommand(); }
  };
  $('#btn-discard').onclick = () => requestDiscard(false);
  $('#btn-confirm').onclick = () => confirmDraft(false);
  const printBtn = $('#btn-confirm-print');
  if (printBtn) printBtn.onclick = () => confirmDraft(false, { print: true });
}

function fieldToPath(field) {
  if (field === 'patient.name' || field === 'patient.age' || field === 'patient.phone') return field;
  if (field === 'findings') return 'findingsText';
  const m = field.match(/^med\.(\d+)\.(\w+)$/);
  if (!m) return null;
  const key = { drug: 'drug', strength: 'strength', unit: 'unit', frequency: 'frequency', duration: 'durationDays' }[m[2]];
  return key ? `medications.${m[1]}.${key}` : null;
}

// Fields the AI model marked as missing or unclear, e.g. "medications.0.durationDays".
function clearUnclear(path) {
  const d = state.draft;
  if (d?.missingOrUnclear?.length) d.missingOrUnclear = d.missingOrUnclear.filter((p) => p !== path);
}

// "clear phone", "clear advice", "clear all medicines": empty that field so it can be said again.
function clearField(field) {
  const d = state.draft;
  const isAllergy = (line) => /allerg/i.test(line);
  switch (field) {
    case 'name': d.patient.name = ''; clearUnclear('patient.name'); return 'Name cleared. Say the name again';
    case 'age': d.patient.age = null; clearUnclear('patient.age'); return 'Age cleared. Say the age again';
    case 'sex': d.patient.sex = ''; clearUnclear('patient.sex'); return 'Sex cleared. Say male or female';
    case 'phone': d.patient.phone = ''; clearUnclear('patient.phone'); return 'Mobile number cleared. Say the number again';
    case 'complaints': d.complaints = []; return 'Complaints cleared';
    case 'diagnosis': d.diagnosis = ''; clearUnclear('diagnosis'); return 'Diagnosis cleared';
    case 'advice': d.advice = []; return 'Advice cleared';
    case 'followUp': d.followUpDays = null; clearUnclear('followUpDays'); return 'Follow-up cleared';
    case 'findings': d.findings = []; return 'Vitals cleared';
    case 'notes': {
      // Allergies live in the notes and the allergy check reads them: clearing the notes keeps them.
      const kept = String(d.notes || '').split('\n').filter(isAllergy);
      d.notes = kept.join('\n');
      return kept.length ? 'Notes cleared. Allergies kept' : 'Notes cleared';
    }
    case 'allergies': {
      d.notes = String(d.notes || '').split('\n').filter((l) => !isAllergy(l)).join('\n');
      const left = recordAllergies(d);
      return left.length ? `Allergy notes cleared, but the dictation still says allergic to ${left.join(', ')}` : 'Allergies cleared';
    }
    case 'medications': {
      if (d.kind === 'intake' || !d.medications.length) return 'No medicines to clear';
      const n = d.medications.length;
      for (let i = n - 1; i >= 0; i--) removeItem('medications', i);
      d.focusMed = null;
      return n === 1 ? 'Cleared 1 medicine' : `Cleared all ${n} medicines`;
    }
    default: return 'Nothing cleared';
  }
}

function removeItem(collection, index) {
  const d = state.draft;
  const [removed] = d[collection].splice(index, 1);
  d.missingOrUnclear = shiftFieldPaths(d.missingOrUnclear, collection, index);
  if (collection === 'medications') {
    d.acknowledged = shiftAcknowledgements(d.acknowledged, index);
    if (ackSnapshot.id === d.id) ackSnapshot.meds.splice(index, 1);
  }
  return removed;
}

const UNCLEAR_LABELS = { durationDays: 'duration', followUpDays: 'follow-up', frequency: 'how often' };
function unclearLabel(d, path) {
  const parts = path.split('.');
  const field = UNCLEAR_LABELS[parts[parts.length - 1]] || parts[parts.length - 1];
  if (parts[0] === 'medications') return `${d.medications[Number(parts[1])]?.drug || `Medicine ${Number(parts[1]) + 1}`} ${field}`;
  if (parts[0] === 'complaints') return `${d.complaints[Number(parts[1])]?.symptom || 'Complaint'} ${field}`;
  return parts[0] === 'patient' ? `patient ${field}` : field;
}

function updateIssues() {
  const d = state.draft;
  if (!d) return null;
  const v = validateDraft(d);
  $$('#record-form [data-path]').forEach((el) => el.classList.remove('is-missing', 'is-warn'));
  const mark = (field, cls) => {
    const path = fieldToPath(field);
    if (path) $(`#record-form [data-path="${path}"]`)?.classList.add(cls);
  };
  const unclear = (d.missingOrUnclear || []).filter((p) => {
    const m = p.match(/^(medications|complaints)\.(\d+)\./);
    return !m || Number(m[2]) < d[m[1]].length; // ignore paths to items that no longer exist
  });
  unclear.forEach((p) => {
    const formPath = p === 'findings' ? 'findingsText' : p === 'advice' ? 'adviceText' : p;
    $(`#record-form [data-path="${formPath}"]`)?.classList.add('is-warn');
  });
  v.warnings.forEach((w) => mark(w.field, 'is-warn'));
  v.blocking.forEach((b) => mark(b.field, 'is-missing'));
  const box = $('#issues');
  if (box) {
    const ok = !v.ok ? '' : d.kind === 'intake'
      ? `<div class="issue issue-ok">✔ Ready to send. ${v.warnings.length ? 'Check the warnings below, then say “Send”.' : 'Say “Send” or tap Send to doctor.'}</div>`
      : `<div class="issue issue-ok">✔ Ready to save. ${v.warnings.length ? 'Check the warnings below, then say “Save”.' : 'Say “Save” to send it to the nurse for printing.'}</div>`;
    // The allergies on record, always in view while the medicines are chosen (and on the printout).
    const allergies = recordAllergies(d);
    box.innerHTML = (allergies.length ? `<div class="issue issue-allergy">⚠ Allergic to: ${esc(allergies.join(', '))}</div>` : '') + ok
      + v.blocking.map((b) => (b.ack
        ? `<div class="issue issue-block issue-ack"><span>⚠ ${esc(b.message)}</span>${b.suggest ? `<button type="button" class="btn btn-sm ack-btn use-dose" data-use-dose="${b.medIndex}:${b.suggest.strength}">Use ${esc(b.suggest.strength)} mg</button>` : ''}<button type="button" class="btn btn-sm ack-btn" data-ack="${esc(b.key)}">I've checked</button></div>`
        : `<div class="issue issue-block">✖ ${esc(b.message)}</div>`)).join('')
      + v.warnings.map((w) => `<div class="issue ${w.acknowledged ? 'issue-acked' : 'issue-warn'}">${w.acknowledged ? '✔' : '⚠'} ${esc(w.message)}</div>`).join('')
      + (unclear.length ? `<div class="issue issue-warn">⚠ The AI model was unsure about: ${esc(unclear.map((p) => unclearLabel(d, p)).join(', '))}. Please check.</div>` : '');
  }
  for (const btn of [$('#btn-confirm'), $('#btn-confirm-print')]) {
    if (!btn) continue;
    btn.disabled = !v.ok;
    btn.title = v.ok ? '' : v.blocking.every((b) => b.ack) ? 'Confirm the warnings first (I\'ve checked, or say “yes”)' : 'Fill in the highlighted fields first';
  }
  return v;
}

function setCommandStatus(text) {
  const el = $('#cmd-status');
  if (el) el.textContent = text;
}

function updateCommandButton() {
  const b = $('#btn-voicecmd');
  if (!b || !micAvailable()) return;
  const on = Boolean(state.command.listener);
  b.textContent = !on ? '🎙 Speak' : heardSoFar() ? '■ Done' : '🎙 Listening…';
  b.classList.toggle('is-on', on);
  b.setAttribute('aria-pressed', String(on));
}

function buildIntakeReadBack(d) {
  const v = validateIntake(d);
  const p = d.patient || {};
  const parts = [[p.name, formatAge(p.age).replace(/yrs?$/, (w) => (w === 'yr' ? 'year' : 'years')), p.sex].filter(Boolean).join(', ')];
  if (d.complaints.length) parts.push(d.complaints.map((c) => c.symptom + (c.durationDays ? ` for ${formatDays(c.durationDays)}` : '')).join(', '));
  if (d.findings.length) parts.push(d.findings.join(', ').replace(/mmHg/g, '').replace(/°F/g, ' degrees').replace(/\/min/g, ''));
  parts.push(v.ok ? 'Say Send to send to the doctor.' : v.blocking[0].ask);
  return parts.filter(Boolean).join('. ');
}

function readBack() {
  const d = state.draft;
  if (!d || !synthesisSupported()) return;
  stopCommandListening();
  const text = d.kind === 'intake' ? buildIntakeReadBack(d) : buildReadBack(d, validateDraft(d));
  setCommandStatus('🔊 Reading back…');
  speak(text, {
    lang: 'en-IN',
    onEnd: () => {
      setCommandStatus('');
      maybeListenAgain();
    },
  });
}

function maybeListenAgain() {
  if (handsFreeOn() && isSpeaking()) return; // another reply is playing: hands-free listens when it ends
  if (state.view === 'review' && state.draft && (state.settings.listenAfterReadBack || handsFreeOn()) && micAvailable()) listenForCommand();
}

// The Speak button. After the read-back (and after each reply) the app may already be listening on
// its own. Pressing the button then must NOT stop it: the doctor is pressing to talk. It only acts as
// "Done" once words have been heard.
function onSpeakButton() {
  if (!state.command.listener) { listenForCommand({ manual: true }); return; }
  if (heardSoFar()) { finishCommandListening(); return; }
  state.command.manual = true;
  state.command.keepListening?.();
  setCommandStatus('🎙 Listening… speak now');
  updateCommandButton();
}

const heardSoFar = () => `${state.command.heard || ''} ${state.command.interim || ''}`.trim();

function listenForCommand({ manual = false } = {}) {
  if (!state.draft || state.command.listener || !micAvailable()) return;
  stopWake(); // hands-free: never two recognitions at once
  stopSpeaking();
  state.command.heard = '';
  state.command.interim = '';
  state.command.manual = manual;
  // Works like the first page: tap Speak, talk (pauses are fine), tap Done. It also finishes by
  // itself after a few seconds of silence, so hands-free use after the read-back still works.
  let silence;
  const stopAfter = (ms) => { clearTimeout(silence); silence = setTimeout(() => listener.stop(), ms); };
  state.command.keepListening = () => stopAfter(15000);
  const show = () => { setCommandStatus(`🎙 “${heardSoFar()}”`); updateCommandButton(); };
  const listener = new Listener({
    lang: state.language,
    processLocally: speechMode() === 'local',
    continuous: true,
    onStart: () => {
      state.command.active = true;
      setCommandStatus(state.command.manual ? '🎙 Listening… speak now' : '🎙 Listening for a command: just speak');
      updateCommandButton();
      stopAfter(state.command.manual ? 15000 : 10000);
    },
    onInterim: (t) => { state.command.interim = t || ''; if (t) { show(); stopAfter(3500); } },
    onFinal: (t) => { state.command.heard = `${state.command.heard} ${t}`.trim(); state.command.interim = ''; show(); stopAfter(afterPhraseMs()); },
    onEnd: () => {
      clearTimeout(silence);
      // Stopped (Escape, read-back, another screen) or replaced by a newer listener: nothing to act on.
      if (state.command.listener !== listener) return;
      const manualSession = state.command.manual;
      state.command.active = false;
      state.command.listener = null;
      state.command.keepListening = null;
      state.command.manual = false;
      // Words still "in progress" when the doctor tapped Done are kept, not lost.
      const heard = heardSoFar();
      state.command.heard = '';
      state.command.interim = '';
      updateCommandButton();
      if (heard) handleVoiceInput(heard);
      else if (manualSession) setCommandStatus('Nothing heard. Tap Speak and try again.');
      else setCommandStatus(handsFreeOn() ? '🎙 Hands-free: listening for a command…' : 'Tap Speak (or hold Space) to give a command.');
    },
    onError: (code) => { if (code !== 'no-speech' && code !== 'aborted') toast(speechErrorMessage(code), 'warn'); },
  });
  state.command.listener = listener;
  updateCommandButton();
  if (!listener.start()) { state.command.listener = null; state.command.active = false; updateCommandButton(); }
}

// Tap "Done": stop listening and act on what was said.
function finishCommandListening() {
  state.command.listener?.stop();
}

function stopCommandListening() {
  if (state.command.listener) {
    state.command.heard = '';
    state.command.listener.abort();
    state.command.listener = null;
  }
  state.command.active = false;
  updateCommandButton();
}

// "… and save" / "… send" at the end: apply everything said, then save (doctor) or send (nurse).
const SAVE_TAIL = /^(.*?)[\s,.;]*(?:\b(?:and|then|aur|phir|mariyu|inka|tarvata)\s+)?\b(save and print|confirm and print|print|save(?: it)?|confirm|send(?: (?:it|to (?:the )?(?:doctor|nurse)))?)(?:\s+(?:karo|kar do|karein|kijiye|kar dijiye|do|cheyyandi|cheyandi|cheyi|chey|cheyyi))?[\s.!]*$/;
// Does this text carry an instruction or clinical content, rather than only "to the doctor" words?
function saysSomething(text, d) {
  const p = parseTranscript(text, { expectName: false });
  if (p.medications.length || p.complaints.length || p.findings.length || p.diagnosis || p.advice.length || p.followUpDays != null) return true;
  const c = parseCommand(text, d);
  return c.type !== 'unknown' && c.type !== 'confirm' || Boolean(c.ask);
}
const SPEAK_FIRST = new Set(['notConfirm', 'note', 'advice', 'setName', 'discard', 'readback', 'repeatLast']);

/**
 * Everything said on the review screen. A single instruction is a command ("remove Amoxicillin").
 * Several instructions in one go ("add cetirizine 10 mg at night for 5 days, paracetamol for 3 days,
 * BP 120 by 80, review after 5 days and save") are read like dictation and merged, then saved.
 */
function handleVoiceInput(raw) {
  const d = state.draft;
  if (!d) return;
  if (handsFreeOn()) {
    state.hf.lastActivity = Date.now();
    if (parseWake(raw, { role: state.role })?.intent === 'off') {
      setHandsFree(false);
      setCommandStatus('Hands-free off.');
      speak('Hands-free off.');
      return;
    }
  }
  const n = normalizeText(raw).toLowerCase();
  const first = parseCommand(n, d);
  if (first.type === 'confirm' || SPEAK_FIRST.has(first.type) && !(first.type === 'readback' && n.split(' ').length > 4)) {
    // A plain "save" / "confirm", or a command that must see the whole sentence (notes keep the original words).
    // "X and save" keeps X as an instruction. But when the whole utterance is already a plain send/save
    // ("daktar daggaraku send", "doktar ke pas send do", as Chrome writes Telugu/Hindi script), the words
    // before "send" only say where it goes: send it.
    const lead = first.type === 'confirm' && SAVE_TAIL.test(n) ? n.match(SAVE_TAIL)[1].trim() : '';
    if (!lead || !saysSomething(lead, d)) { handleCommand(raw); return; }
  }
  const tail = n.match(SAVE_TAIL);
  const body = (tail ? tail[1] : n).trim().replace(/^(?:ok|okay|so)\s+/, '');
  const save = Boolean(tail);
  const print = Boolean(tail && /print/.test(tail[2]));
  let reply = '';
  if (body) {
    // Several things in one breath, even without "and" ("diagnosis viral fever review after 3 days"):
    // read it like dictation so nothing is dropped. One thing alone stays a command ("remove X").
    const parsed = parseTranscript(body, { expectName: false });
    const kinds = [parsed.diagnosis, parsed.complaints.length, parsed.findings.length, parsed.advice.length, parsed.followUpDays != null, parsed.medications.length].filter(Boolean).length;
    const mentions = findMedicationMentions(body).length;
    // Only details of one medicine ("twice a day and after food"): they go to the current medicine.
    const onlyDetails = mentions === 0 && kinds === 0 && Object.keys(parseMedAttributes(body)).length > 0;
    const several = !onlyDetails && (mentions > 1 || kinds >= 2 || /[,;]|\b(?:and|aur|mariyu|also|then|phir)\b/.test(body));
    const cmd = several ? { type: 'unknown' } : parseCommand(body, d);
    if (cmd.type === 'confirm' || (SPEAK_FIRST.has(cmd.type) && !save)) { handleCommand(body); return; }
    reply = handleCommand(body, { quiet: true, cmd });
    if (reply == null) {
      if (!save) return; // "not understood" was already shown
      setCommandStatus(`Not understood: “${raw}”. Nothing saved.`);
      speak("Sorry, I didn't catch that. Nothing was saved.", { onEnd: maybeListenAgain });
      return;
    }
  }
  if (save) {
    if (reply) setCommandStatus(`✓ ${reply}`);
    confirmDraft(true, { print });
    return;
  }
  const v = validateDraft(d);
  speak(`${reply}. ${v.ok ? (d.kind === 'intake' ? 'Say Send to send to the doctor.' : 'Say Save to send it to the nurse.') : v.blocking[0].ask}`, { onEnd: maybeListenAgain });
}

/** Apply one command. Returns what was done (for the status line), or null if nothing was understood. */
function handleCommand(text, { quiet = false, cmd: given } = {}) {
  const d = state.draft;
  if (!d) return null;
  let cmd = given || parseCommand(text, d);
  // Details said without a medicine name go to the current medicine (not "the first one missing it").
  if (cmd.implicit) {
    const attrs = cmd.type === 'setDuration' ? { durationDays: cmd.days } : { frequency: cmd.frequency, ...(cmd.asNeeded ? { asNeeded: true } : {}) };
    cmd = { type: 'setAttrs', index: focusIndex(d), attrs };
  }
  if (Number.isInteger(cmd.index) && cmd.index >= 0 && cmd.type !== 'removeMed') d.focusMed = cmd.index;
  const say = (msg, opts) => { if (!quiet) speak(msg, opts); };
  setCommandStatus(`Heard: “${text}”`);
  let reply = '';
  switch (cmd.type) {
    case 'confirm': confirmDraft(true, { print: Boolean(cmd.print) }); return '';
    case 'advice': {
      // Keep the doctor's own words, in their language, for the patient.
      const own = adviceWords(text) || cmd.text;
      if (!own) { // "Advice" alone, then a pause: the Advice microphone takes the words that follow
        fieldDictation('advice', $('[data-mic="advice"]'));
        return quiet ? null : '';
      }
      d.advice.push(own.charAt(0).toUpperCase() + own.slice(1));
      reply = `Advice: ${own}`;
      break;
    }
    case 'setAttrs': {
      if (d.kind === 'intake') return handleCommand(text, { quiet, cmd: { type: 'unknown' } });
      const i = cmd.index >= 0 ? cmd.index : focusIndex(d);
      if (i < 0) {
        setCommandStatus('Say the medicine name first, e.g. “add Paracetamol”.');
        say('Which medicine? Say the medicine name first.', { onEnd: maybeListenAgain });
        return quiet ? null : '';
      }
      reply = applyMedAttrs(i, cmd.attrs);
      break;
    }
    case 'note': {
      // Keep the doctor's own words (and script) for the note, not the romanized form. An allergy is kept as
      // "Allergic to …", the form the allergy check reads.
      const own = cmd.allergy ? cmd.text : (noteWords(text).trim() || cmd.text);
      if (!String(d.notes || '').split('\n').includes(own)) d.notes = d.notes ? `${d.notes}\n${own}` : own;
      reply = cmd.allergy ? `Noted: ${own}` : 'Note added';
      break;
    }
    case 'repeatLast': {
      if (d.kind === 'intake') { reply = 'Medicines are added by the doctor'; break; }
      const h = patientHistory(d.patient, state.visits, state.appointments, { excludeAppointmentId: d.appointmentId, excludeVisitId: d.editingId, current: d });
      if (!h.suggestions.length) {
        setCommandStatus('No earlier prescription to repeat.');
        say(h.prescriptions.length ? 'All medicines from the last prescription are already added.' : 'There is no earlier prescription for this patient.', { onEnd: maybeListenAgain });
        return '';
      }
      reply = addSuggestions(h.suggestions);
      break;
    }
    case 'notConfirm':
      setCommandStatus('Okay, not saving.');
      say('Okay, not saving.', { onEnd: maybeListenAgain });
      return '';
    case 'discard': requestDiscard(true); return '';
    case 'readback': readBack(); return '';
    case 'acknowledge': {
      // "Yes" confirms the warning that was just asked about (always blocking[0] in the read-back),
      // one at a time, so the doctor hears every warning before it is confirmed.
      const v = validateDraft(d);
      const first = v.blocking[0];
      if (!first) { reply = 'Nothing to confirm'; break; }
      if (!first.ack) {
        setCommandStatus(`Still needed: ${first.message}`);
        say(first.ask, { onEnd: maybeListenAgain });
        return '';
      }
      acknowledge([first.key]);
      reply = 'Noted';
      break;
    }
    case 'useSuggested': {
      const v = validateDraft(d);
      const issue = v.blocking.find((b) => b.suggest);
      if (!issue) { reply = 'There is no suggested dose to use'; break; }
      reply = useSuggestedDose(issue.medIndex, issue.suggest.strength);
      break;
    }
    case 'updateMed': {
      // The doctor re-stated a medicine already on the record with new details.
      const m = d.medications[cmd.index];
      const n = cmd.med;
      if (n.strength != null) { m.strength = n.strength; if (n.unit) { m.unit = n.unit; m.unitAssumed = Boolean(n.unitAssumed); } }
      if (n.frequency) m.frequency = n.frequency;
      if (n.asNeeded) m.asNeeded = true;
      if (n.durationDays != null) { m.durationDays = n.durationDays; m.ongoing = false; }
      if (n.ongoing) { m.ongoing = true; m.durationDays = null; }
      if (n.instructions) m.instructions = n.instructions;
      reply = `${m.drug} updated: ${medLine(m)}`;
      break;
    }
    case 'setStrength': {
      const m = d.medications[cmd.index];
      clearUnclear(`medications.${cmd.index}.strength`);
      if (cmd.unit) clearUnclear(`medications.${cmd.index}.unit`);
      m.strength = cmd.value;
      if (cmd.unit) { m.unit = cmd.unit; m.unitAssumed = false; } else applyUnitAssumptions(d);
      reply = `${m.drug} set to ${m.strength} ${m.unit}`.trim();
      break;
    }
    case 'setDuration': {
      if (cmd.all) {
        // "all for 5 days": every medicine except those to continue (a long-term medicine keeps going).
        const set = [];
        d.medications.forEach((x, i) => {
          if (x.ongoing) return;
          clearUnclear(`medications.${i}.durationDays`);
          x.durationDays = cmd.days;
          set.push(x.drug);
        });
        const kept = d.medications.filter((x) => x.ongoing).map((x) => x.drug);
        reply = set.length ? `${set.join(', ')} for ${formatDays(cmd.days)}${kept.length ? `; ${kept.join(', ')} continued` : ''}` : 'Every medicine is to be continued';
        break;
      }
      const m = d.medications[cmd.index];
      clearUnclear(`medications.${cmd.index}.durationDays`);
      m.durationDays = cmd.days;
      m.ongoing = false;
      reply = `${m.drug} for ${formatDays(cmd.days)}`;
      break;
    }
    case 'setFrequency': {
      const m = d.medications[cmd.index];
      clearUnclear(`medications.${cmd.index}.frequency`);
      if (cmd.asNeeded) m.asNeeded = true;
      if (cmd.frequency) m.frequency = cmd.frequency;
      reply = `${m.drug}, ${m.frequency}`;
      break;
    }
    case 'setOngoing': {
      const m = d.medications[cmd.index];
      clearUnclear(`medications.${cmd.index}.durationDays`);
      m.ongoing = true;
      m.durationDays = null;
      reply = `${m.drug}, continue`;
      break;
    }
    case 'followUp': clearUnclear('followUpDays'); d.followUpDays = cmd.days; reply = `Review in ${formatDays(cmd.days)}`; break;
    case 'addMeds': {
      if (d.kind === 'intake') { cmd = { type: 'unknown' }; return handleCommand(text, { quiet, cmd }); } // intake: read it as intake data
      // A medicine that is already on the record is updated, not added twice.
      const done = [];
      for (const n of cmd.meds) {
        const m = d.medications.find((x) => x.drug.toLowerCase() === n.drug.toLowerCase());
        if (!m) { d.medications.push(n); d.focusMed = d.medications.length - 1; done.push(`Added ${n.drug}`); continue; }
        for (const [k, v] of Object.entries(n)) if (v !== null && v !== '' && v !== false && k !== 'spoken') m[k] = v;
        d.focusMed = d.medications.indexOf(m);
        done.push(`${m.drug} updated`);
      }
      reply = done.join(', ');
      break;
    }
    case 'replaceDrug': {
      // "change Oleanz to Olvance", "I meant Olvance": a misheard (often sound-alike) medicine. Keep the dose
      // details; the doctor's earlier confirmations for this medicine are dropped because the drug changed.
      if (d.kind === 'intake') { cmd = { type: 'unknown' }; return handleCommand(text, { quiet, cmd }); }
      const m = d.medications[cmd.index];
      const before = brandOf(m) || m.drug;
      m.drug = cmd.drug;
      m.spoken = cmd.spoken || cmd.drug;
      delete m.heardAs;
      delete m.unlisted;
      clearUnclear(`medications.${cmd.index}.drug`);
      reply = `${before} changed to ${brandOf(m) || m.drug}`;
      break;
    }
    case 'setName': d.patient.name = cmd.name; reply = `Name: ${cmd.name}`; break;
    case 'addComplaint': {
      // "add complaint shoulder and neck stiffness for 3 days": kept in the words said when not a known complaint.
      const add = complaintsFrom(cmd.text);
      if (!add.length) return handleCommand(text, { quiet, cmd: { type: 'unknown', ask: 'Which complaint? Say it after the word complaint.' } });
      d.complaints = mergeRecords(d, { complaints: add }).complaints;
      reply = `Complaint: ${add.map((c) => c.symptom + (c.durationDays != null ? ` (${formatDays(c.durationDays)})` : '')).join(', ')}`;
      break;
    }
    case 'removeFinding': {
      // "remove pulse": take that vital off the record, to say it again
      const key = cmd.label.toLowerCase();
      const before = d.findings.length;
      d.findings = d.findings.filter((f) => !String(f).toLowerCase().startsWith(key));
      reply = d.findings.length < before ? `Removed ${cmd.label}` : `No ${cmd.label} reading to remove`;
      break;
    }
    case 'removeMed': { const m = removeItem('medications', cmd.index); d.focusMed = null; reply = `${cmd.cleared ? 'Cleared' : 'Removed'} ${m.drug}`; break; }
    case 'clearField': reply = clearField(cmd.field); break;
    default: {
      // Not a fixed command: read it like dictation ("BP 120 by 80", "temperature 101",
      // "diagnosis viral fever", "advice drink water", "cough for 3 days") and merge what it finds.
      // parseCommand asks instead ("Amoxicillin 7: milligrams or days?"): change nothing, ask the doctor.
      if (cmd.ask) { setCommandStatus(cmd.ask); speak(cmd.ask, { onEnd: maybeListenAgain }); return; }
      const extra = parseTranscript(text, { expectName: false, intake: d.kind === 'intake' });
      if (d.kind === 'intake') Object.assign(extra, { medications: [], diagnosis: '', advice: [], followUpDays: null });
      const p = extra.patient;
      const found = [
        ...extra.complaints.map((c) => c.symptom), ...extra.findings, extra.diagnosis && `Diagnosis ${extra.diagnosis}`,
        ...extra.medications.map((m) => m.drug), ...extra.advice.map((a) => `Advice: ${a}`), extra.followUpDays != null && `Review in ${formatDays(extra.followUpDays)}`,
        p.age != null && p.age !== '' && `Age ${formatAge(p.age)}`, p.sex, p.phone && `Mobile ${p.phone}`,
      ].filter(Boolean);
      if (found.length) {
        const merged = mergeRecords(d, extra);
        Object.assign(d, { ...merged, patient: { ...merged.patient } });
        const lastMed = extra.medications.at(-1);
        if (lastMed) d.focusMed = d.medications.findIndex((x) => x.drug.toLowerCase() === lastMed.drug.toLowerCase());
        reply = `Updated: ${found.join(', ')}`;
        break;
      }
      // Still not understood: the AI model may interpret it (asynchronously, edits only).
      // In a multi-instruction utterance ("… and save") we never save on a guess.
      if (quiet) { setCommandStatus(`Not understood: “${text}”`); return null; }
      if (state.config.llmEnabled && d.kind !== 'intake') { commandWithAI(text, d); return ''; }
      commandNotUnderstood(text);
      return null;
    }
  }
  if (quiet) { renderReview(); setCommandStatus(`✓ ${reply}`); return reply; }
  afterCommand(reply);
  return reply;
}

function afterCommand(reply) {
  const d = state.draft;
  renderReview();
  setCommandStatus(`✓ ${reply}`);
  const v = validateDraft(d);
  speak(`${reply}. ${v.ok ? (d.kind === 'intake' ? 'Say Send to send to the doctor.' : 'Say Save to send it to the nurse.') : v.blocking[0].ask}`, { onEnd: maybeListenAgain });
  return reply;
}

function commandNotUnderstood(text) {
  setCommandStatus(`Not understood: “${text}”`);
  toast(`No command recognised in “${text}”. Try: “add Cetirizine 10 mg at night for 5 days”.`, 'warn');
  speak("Sorry, I didn't catch that. Please say it again.", { onEnd: maybeListenAgain });
}

// The on-device command parser did not understand: ask the AI model for a JSON patch.
// Only edits are accepted (never Save, Confirm or Discard), and the patch is re-checked here.
async function commandWithAI(text, d) {
  setCommandStatus(`🧠 Interpreting “${text}”…`);
  let ops = [];
  let reply = '';
  state.command.busy = true; // hands-free: no microphone while the reply is on its way
  try {
    const res = await fetch('/api/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: text, record: sanitizeRecord(d) }),
    });
    if (res.ok) ({ ops = [], reply = '' } = await res.json());
  } catch { /* fall through to "not understood" */ } finally { state.command.busy = false; }
  if (state.draft !== d || state.view !== 'review') return; // the draft changed while waiting
  const { record, applied } = applyRecordPatch(d, ops);
  if (!applied.length) { commandNotUnderstood(text); return; }
  state.draft = { ...d, ...record };
  persistDraft();
  // The model can only edit fields, so a reply claiming it saved, confirmed, sent or printed is never spoken.
  const said = String(reply || '').trim();
  afterCommand(!said || /sav|confirm|sent|send|print|discard/i.test(said) ? 'Record updated' : said);
}

let saving = false;
async function confirmDraft(byVoice, { print = false } = {}) {
  const d = state.draft;
  if (!d || saving) return;
  const v = validateDraft(d);
  if (!v.ok) {
    updateIssues();
    toast(`Can't ${d.kind === 'intake' ? 'send' : 'save'} yet: ${v.blocking[0].message}.`, 'error');
    speak(`Cannot ${d.kind === 'intake' ? 'send' : 'save'} yet. ${v.blocking[0].ask}`, { onEnd: byVoice ? maybeListenAgain : undefined });
    return;
  }
  stopCommandListening();
  saving = true;
  try {
    if (d.kind === 'intake') await sendIntake(d);
    else await saveConsult(d, byVoice, print);
  } catch (err) {
    toast(`Not saved: ${err.message}. Your draft is kept; try again.`, 'error');
    speak('Not saved. Please try again.');
  } finally {
    saving = false;
  }
}

// Nurse: the intake joins today's queue with a token number.
async function sendIntake(d) {
  const appt = await createAppointment({
    patient: d.patient, complaints: d.complaints, findings: d.findings, notes: d.notes,
    transcript: d.transcript, language: d.language, takenBy: 'nurse',
  });
  state.draft = null;
  state.transcript = '';
  await refreshClinic();
  const info = queueInfo();
  const ahead = info.waiting.filter((a) => a.token < appt.token).length;
  const wait = ahead || info.busy ? ` ${ahead} ahead, about ${info.eta(info.waiting.find((a) => a.id === appt.id) || appt)} minutes.` : ' Next in line.';
  toast(`Token ${appt.token}: ${appt.patient.name} sent to the doctor.${wait}`, 'ok');
  speak(`Token ${appt.token}. ${appt.patient.name} sent to the doctor.${wait}`);
  show('home');
}

// Doctor: save the prescription and hand it to the nurse desk ("ready to print").
// Walk-in patients get a queue entry too, so every prescription reaches the nurse the same way.
// Printing is the nurse's job; on a device used without roles, "save and print" still prints here.
async function saveConsult(d, byVoice, print) {
  const record = JSON.parse(JSON.stringify({ ...d, status: 'confirmed', confirmedAt: Date.now(), confirmedBy: byVoice ? 'voice' : 'tap' }));
  const original = d.editingId ? state.visits.find((x) => x.id === d.editingId) : null;
  if (original) {
    // Editing a saved visit: keep its id and original date, record when it was changed.
    record.id = original.id;
    record.confirmedAt = original.confirmedAt;
    record.editedAt = Date.now();
    record.appointmentId = original.appointmentId || record.appointmentId;
  }
  delete record.editingId;
  delete record.kind;
  delete record.token;
  let apptId = record.appointmentId;
  if (!apptId && state.role) {
    const walkIn = await createAppointment({ patient: record.patient, complaints: record.complaints, findings: record.findings, notes: '', transcript: record.transcript, language: record.language, takenBy: 'doctor (walk-in)' });
    apptId = walkIn.id;
    record.appointmentId = apptId;
  }
  const saved = await saveVisit(record);
  const at = state.visits.findIndex((x) => x.id === saved.id);
  if (at >= 0) state.visits[at] = saved; else state.visits.push(saved);
  // A changed prescription goes back to the nurse to be printed again.
  if (apptId) await updateAppointment(apptId, { status: 'ready', visitId: saved.id }).catch(() => toast('Saved, but the nurse desk was not updated.', 'warn'));
  state.draft = null;
  state.transcript = '';
  state.rxId = saved.id;
  await refreshClinic();
  const name = saved.patient.name;
  if (state.role === 'doctor') {
    const next = queueInfo().waiting[0];
    toast(`${original ? 'Updated' : 'Saved'}: ${name}'s prescription is with the nurse for printing.${next ? ` Next: Token ${next.token}, ${next.patient?.name || ''}.` : ''}`, 'ok');
    speak(`${original ? 'Updated' : 'Saved'}. Sent to the nurse.${next ? ` Next patient, token ${next.token}.` : ''}`);
    show('home');
    return;
  }
  show('rx');
  toast(original ? 'Prescription updated.' : 'Prescription saved.', 'ok');
  if (print) {
    speak(`Saved. Printing the prescription for ${name}.`);
    setTimeout(() => window.print(), 300);
  } else {
    speak(`${original ? 'Updated' : 'Saved'}. The prescription for ${name} is ready.`);
  }
}

// ---------- nurse: print and hand over ----------
function apptForVisit(visitId) {
  return state.appointments.find((a) => a.visitId === visitId) || null;
}

async function printFromDesk(apptId, { backToDesk = false, handover = false } = {}) {
  const a = state.appointments.find((x) => x.id === apptId);
  if (!a?.visitId) return;
  state.rxId = a.visitId;
  show('rx');
  setTimeout(async () => {
    window.print(); // returns when the print dialog closes
    const printed = updateAppointment(a.id, { printed: true }).catch(() => {});
    if (handover) { await printed; markHandedOver(a.id, { spoken: true }); return; }
    printed.then(() => refreshClinic());
    if (backToDesk && state.view === 'rx') show('home'); // "ClinVox, print": back to listening on the desk
  }, 300);
}

async function markHandedOver(apptId, { spoken = false } = {}) {
  try {
    const a = await updateAppointment(apptId, { status: 'completed' });
    toast(`Token ${a.token}: ${a.patient?.name || ''} handed over. Done.`, 'ok');
    if (spoken) speak(`Token ${a.token} handed over.`);
    await refreshClinic();
    if (state.view === 'home') updateDesk();
    else show('home');
  } catch (err) { toast(`Could not update: ${err.message}`, 'error'); }
}

function readyRow(a) {
  const v = state.visits.find((x) => x.id === a.visitId);
  const meds = (v?.medications || []).map((m) => m.drug).join(', ') || 'No medicines';
  const follow = v?.followUpDays ? ` · review ${formatDate(addDays(v.confirmedAt, v.followUpDays))}` : '';
  return `<div class="queue-row ready">
      <span class="token" aria-label="Token ${a.token}">${a.token}</span>
      <span class="q-main"><strong>${esc(a.patient?.name || 'Unnamed')}</strong> <span class="muted">${esc(whoLine(a.patient))}</span>
        <small>℞ ${esc(meds)}${esc(follow)}</small></span>
      <span class="q-status">${a.printedAt ? '<span class="chip chip-ok">Printed</span>' : '<span class="chip chip-ready">Not printed</span>'}</span>
      <span class="q-action">
        <button class="btn btn-primary btn-sm" type="button" data-print="${esc(a.id)}">🖨 ${a.printedAt ? 'Print again' : 'Print'}</button>
        <button class="btn btn-sm" type="button" data-handover="${esc(a.id)}">✓ Handed over</button>
      </span>
    </div>`;
}

// Discarding loses the consultation, so it always needs a second "discard" (voice) or tap.
function requestDiscard(byVoice) {
  if (state.discardArmedUntil > Date.now()) { state.discardArmedUntil = 0; discardDraft(); return; }
  state.discardArmedUntil = Date.now() + 8000;
  const btn = $('#btn-discard');
  if (btn) btn.textContent = 'Tap again to discard';
  setTimeout(() => {
    if (state.discardArmedUntil && state.discardArmedUntil <= Date.now()) {
      state.discardArmedUntil = 0;
      const b = $('#btn-discard');
      if (b) b.textContent = 'Discard';
    }
  }, 8100);
  const msg = state.draft?.editingId ? 'Say discard again to drop your changes.' : 'Say discard again to delete this draft. Nothing will be saved.';
  if (byVoice) {
    setCommandStatus(`⚠ ${msg}`);
    speak(msg, { onEnd: maybeListenAgain });
  } else {
    toast('Tap Discard again to confirm. Nothing will be saved.', 'warn');
  }
}

function discardDraft() {
  stopCommandListening();
  const editingId = state.draft?.editingId;
  const apptId = !editingId && state.draft?.appointmentId;
  if (apptId) updateAppointment(apptId, { status: 'waiting' }).then(() => refreshClinic()).catch(() => {});
  state.draft = null;
  state.transcript = '';
  state.appendMode = false;
  if (editingId) {
    speak('Changes discarded.');
    toast('Changes discarded. The saved prescription is unchanged.');
    state.rxId = editingId;
    show('rx');
    return;
  }
  speak('Discarded.');
  toast(apptId ? 'Discarded. The patient is back in the waiting queue.' : 'Draft discarded. Nothing was saved.');
  show('home');
}

// ---------- prescription ----------
function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

function renderRx() {
  const rec = state.visits.find((v) => v.id === state.rxId);
  if (!rec) { show('home'); return; }
  const s = state.settings;
  const p = rec.patient || {};
  const when = new Date(rec.confirmedAt);
  const line = (label, value) => (value ? `<p><span class="rx-label">${label}</span>${esc(value)}</p>` : '');
  const plang = cardLangFor(rec);
  $('#view-rx').innerHTML = `
    <div class="rx-toolbar no-print">
      <button class="btn btn-primary" id="btn-next" type="button">${state.role === 'nurse' ? '← Nurse desk' : state.role === 'doctor' && queueInfo().waiting.length ? `▶ Next patient (Token ${queueInfo().waiting[0].token})` : '🎙 Next patient'}</button>
      ${state.role === 'nurse' ? '' : '<button class="btn" id="btn-edit" type="button">✏️ Edit / add more</button>'}
      ${state.role === 'nurse' && apptForVisit(rec.id) && apptForVisit(rec.id).status !== 'completed' ? '<button class="btn btn-success" id="btn-handover" type="button">✓ Handed over</button>' : ''}
      ${state.role === 'doctor' ? '' : '<button class="btn" id="btn-print" type="button">🖨 Print / save PDF</button>'}
      ${state.role === 'nurse' && apptForVisit(rec.id) && apptForVisit(rec.id).status !== 'completed' ? nurseVoiceButton() : ''}
      <label class="rx-explain" title="Language of the printed timetable and the QR phone page">🗓
        <select id="rx-lang" aria-label="Timetable language">${CARD_LANGS.map((l) => `<option value="${l}" ${l === plang ? 'selected' : ''}>${LANG_NAMES[l]}</option>`).join('')}</select>
      </label>
      <button class="btn" id="btn-copy" type="button">Copy as text</button>
      <button class="btn" id="btn-fhir" type="button">Export FHIR R4 JSON</button>
      <button class="btn btn-ghost" id="btn-all" type="button">All visits</button>
      <button class="btn" id="btn-explain" type="button" aria-expanded="false" aria-controls="explain">🗣 Explain to patient</button>
      <button class="btn" id="btn-dispense" type="button" aria-expanded="false" aria-controls="dispense">💊 Pharmacist check</button>
    </div>
    <section class="explain no-print" id="explain" hidden>
      <h3>Explain to the patient</h3>
      <p class="small">ClinVox reads this prescription aloud in the patient's language, from fixed sentences (no AI translation), then asks one question to check they understood.</p>
      <div class="explain-row">
        <label class="explain-lang">Language
          <select id="explain-lang">${Object.entries(PATIENT_LANGS).map(([k, l]) => `<option value="${k}">${l.label}</option>`).join('')}</select>
        </label>
        <button class="btn btn-primary" id="btn-explain-go" type="button">▶ Explain and ask</button>
      </div>
      <p class="small explain-voice" id="explain-voice"></p>
      <ol class="explain-lines" id="explain-lines"></ol>
      <p class="explain-q" id="explain-q"></p>
      <div class="explain-row">
        <input id="explain-answer" type="text" placeholder="Or type the patient's answer" autocomplete="off" aria-label="Patient's answer">
        <button class="btn" id="btn-explain-check" type="button">Check answer</button>
      </div>
      <div id="explain-result" aria-live="polite"></div>
    </section>
    <section class="dispense no-print" id="dispense" hidden>
      <h3>Pharmacist check</h3>
      <p class="small">Before handing over, say or type the medicine you picked and its strength, e.g. “Olvance 20”. ClinVox checks it against this prescription.</p>
      <div class="dispense-row">
        <input id="dispense-text" type="text" placeholder="e.g. Olvance 20" autocomplete="off" aria-label="Medicine being handed over">
        ${micAvailable() ? '<button class="btn" id="btn-dispense-mic" type="button">🎙 Speak</button>' : ''}
        <button class="btn btn-primary" id="btn-dispense-check" type="button">Check</button>
      </div>
      <div id="dispense-result" aria-live="polite"></div>
    </section>
    <article class="rx" id="rx-sheet">
      <header class="rx-head">
        <div><h2>${esc(s.clinicName)}</h2><p>${esc(s.clinicAddress)}</p></div>
        <div class="rx-doc"><strong>${esc(s.doctorName)}</strong><span>Reg. No. ${esc(s.registrationNo)}</span></div>
      </header>
      <div class="rx-patient">
        <div><strong>${esc(p.name || '—')}</strong>${p.age != null && p.age !== '' ? ` · ${esc(formatAge(p.age))}` : ''}${p.sex ? ` · ${esc(p.sex)}` : ''}</div>
        <div>${formatDate(when)} · ${timeOf(when)}</div>
      </div>
      ${recordAllergies(rec).length ? `<p class="rx-allergy"><span class="rx-label">Allergies</span>⚠ ${esc(recordAllergies(rec).join(', '))}</p>` : ''}
      ${line('Complaints', (rec.complaints || []).map((c) => c.symptom + (c.durationDays ? ` (${formatDays(c.durationDays)})` : '')).join(', '))}
      ${line('Findings', (rec.findings || []).join(', '))}
      ${line('Diagnosis', rec.diagnosis)}
      <div class="rx-symbol" aria-hidden="true">℞</div>
      <table class="rx-table">
        <thead><tr><th>#</th><th>Medicine</th><th>Dose</th><th>How often</th><th>Duration</th><th>Instructions</th></tr></thead>
        <tbody>${(rec.medications || []).map((m, i) => `<tr><td>${i + 1}</td><td><strong>${esc(m.drug)}</strong>${brandOf(m) ? ` <span class="rx-brand">(${esc(brandOf(m))})</span>` : ''}${useOf(m.drug) ? `<span class="rx-use">for ${esc(useOf(m.drug))}</span>` : ''}</td><td>${esc(formatDose(m))}</td><td>${esc(formatFrequency(m))}</td><td>${esc(formatDuration(m))}</td><td>${esc(m.instructions || '—')}</td></tr>`).join('') || '<tr><td colspan="6">No medicines</td></tr>'}</tbody>
      </table>
      ${line('Advice', (rec.advice || []).join('; '))}
      ${rec.followUpDays ? line('Follow-up', `${formatDate(addDays(when, rec.followUpDays))} (in ${formatDays(rec.followUpDays)})`) : ''}
      <p class="rx-teachback" id="rx-teachback"${rec.teachBack ? '' : ' hidden'}>${esc(teachBackSummary(rec.teachBack))}</p>
      ${patientCardHTML(rec, plang)}
      <footer class="rx-foot">
        <span>Confirmed ${rec.confirmedBy === 'voice' ? 'by voice ' : ''}at ${timeOf(when)}${rec.editedAt ? ` · edited ${formatDate(new Date(rec.editedAt))} ${timeOf(new Date(rec.editedAt))}` : ''} · dictated with ${DICTATED_WITH[rec.dictatedWith] || 'ClinVox'}</span>
        <span class="rx-sign">Signature</span>
      </footer>
    </article>`;
  $('#btn-next').onclick = () => {
    const next = state.role === 'doctor' ? queueInfo().waiting[0] : null;
    if (next) startConsult(next);
    else if (state.role) show('home');
    else startNew();
  };
  const nv = $('#btn-nurse-voice');
  if (nv) nv.onclick = () => nurseVoiceCommand(nv);
  $('#rx-lang').onchange = (e) => {
    state.rxLang = { ...(state.rxLang || {}), [rec.id]: e.target.value };
    renderRx();
  };
  const handover = $('#btn-handover');
  if (handover) handover.onclick = () => markHandedOver(apptForVisit(rec.id).id);
  if (!$('#btn-edit')) { bindRxRest(rec, s, p, when); return; }
  $('#btn-edit').onclick = () => {
    const copy = JSON.parse(JSON.stringify(rec));
    state.draft = { ...copy, status: 'draft', kind: 'consult', editingId: rec.id };
    state.appendMode = false;
    show('review');
  };
  bindRxRest(rec, s, p, when);
}

// ---------- Wispr Flow as the speech engine ----------
// Flow types what the doctor says into the focused box. With Flow on, the consultation box is focused, a
// spoken "done" at the end ("…review in 4 days. Done.") structures it with no tap, and on the review screen a
// command dictated into the command box ("change it to Olvance", "five days", "save") runs like a spoken one.
const FLOW_HELP = 'Wispr Flow on: click in the box, press your Flow shortcut (hold Fn on a Mac, Ctrl + Windows on Windows) and speak. End with “done” and ClinVox structures it.';

// Server speech (server-speech.js): record here, the clinic's server transcribes with the Wispr Flow API or
// its own open-source model (EkaCare's Parrotlet, IndicConformer, Whisper…). Shown only when one is set up.
const SERVER_SPEECH = { 'wispr-flow': 'the Wispr Flow API', sarvam: 'Sarvam', 'open-model': "the clinic's own model" };
// Listening everywhere through server speech: on by default with Sarvam (made for Indian languages), a choice
// in Settings for the other engines. "listenWith": 'server' | 'browser' (unset = the default). A clinic that
// turned cloud speech off keeps audio off cloud services: Sarvam only if they tick it themselves.
const listenWithServer = () => Boolean(SERVER_SPEECH[state.config.serverSpeech])
  && (state.hf.sarvam && state.config.serverSpeech === 'sarvam' ? 'server' : state.settings.listenWith || (state.config.serverSpeech === 'sarvam' && state.settings.allowCloudSpeech !== false ? 'server' : 'browser')) === 'server';
function applyListenEngine() {
  setServerRecognition(listenWithServer() ? serverRecognition((audio, lang) => transcribeAudio(audio, lang)) : null);
}
// The top-bar switch (and "ClinVox, use Sarvam" / "use browser"): which engine every microphone listens with,
// remembered on this device; the same setting as Settings → "Listen with Sarvam". An open microphone keeps
// its engine until it closes; the next one uses the new choice.
function setListenEngine(engine, { spoken = false } = {}) {
  if (engine === 'server' && !SERVER_SPEECH[state.config.serverSpeech]) {
    const msg = 'Sarvam speech is not set up on this server. Add SARVAM_API_KEY and restart ClinVox.';
    toast(msg, 'warn'); if (spoken) speak('Sarvam is not set up.'); return;
  }
  if (state.listening) { toast('Stop the microphone first, then switch.', 'warn'); return; }
  state.settings = { ...state.settings, listenWith: engine };
  saveSettings(state.settings);
  state.hf.sarvam = false;
  applyListenEngine();
  renderBadges();
  stopWake(); // restarts with the new engine where it applies
  syncWake();
  if (state.view === 'capture') updateMicUI();
  const name = engine === 'server' ? SERVER_SPEECH[state.config.serverSpeech] : "the browser's speech";
  toast(`🎙 Listening with ${name}.`, 'ok');
  if (spoken) speak(engine === 'server' ? `Using ${SERVER_SPEECH[state.config.serverSpeech]}.` : 'Using browser speech.');
}
// The same switch on the doctor's desk and the dictation screen: [Sarvam | Browser].
function engineSwitchHtml() {
  if (!SERVER_SPEECH[state.config.serverSpeech]) return '';
  const name = state.config.serverSpeech === 'sarvam' ? 'Sarvam' : SERVER_SPEECH[state.config.serverSpeech];
  const server = listenWithServer();
  return `<div class="engine-switch" role="group" aria-label="The microphone listens with">
    <span class="small muted">🎙 Mic listens with</span>
    <button type="button" class="btn btn-sm btn-ghost hf-toggle" data-engine="server" aria-pressed="${server}">${esc(name)}</button>
    <button type="button" class="btn btn-sm btn-ghost hf-toggle" data-engine="browser" aria-pressed="${!server}">Browser</button>
  </div>`;
}
function renderEngineButton() {
  const server = listenWithServer();
  document.querySelectorAll('[data-engine]').forEach((b) => b.setAttribute('aria-pressed', String((b.dataset.engine === 'server') === server)));
  const btn = $('#btn-engine');
  if (!btn) return;
  btn.hidden = !SERVER_SPEECH[state.config.serverSpeech];
  if (btn.hidden) return;
  const name = state.config.serverSpeech === 'sarvam' ? 'Sarvam' : SERVER_SPEECH[state.config.serverSpeech];
  btn.textContent = `🎙 Speech: ${server ? name : 'Browser'}${state.hf.sarvam && !(state.settings.listenWith === 'server') ? ' (this patient)' : ''}`;
  btn.setAttribute('aria-pressed', String(server));
  btn.title = server
    ? `Listening with ${SERVER_SPEECH[state.config.serverSpeech]}. Click to use the browser's speech (or say “ClinVox, use browser”).`
    : `Listening with the browser's speech. Click to use ${SERVER_SPEECH[state.config.serverSpeech]} (or say “ClinVox, use Sarvam”).`;
}

// The "Sarvam" wake word: listen through Sarvam for this patient (dictation, review commands, 🎙 buttons),
// whatever Settings say. It ends back on the desk (show('home')), where "ClinVox" follows Settings again.
function useSarvamForPatient(on) {
  if (on && state.config.serverSpeech !== 'sarvam') {
    toast('Sarvam speech is not set up on this server (SARVAM_API_KEY), so the browser\'s speech listens.', 'warn');
    on = false;
  }
  if (Boolean(state.hf.sarvam) === Boolean(on)) return;
  state.hf.sarvam = Boolean(on);
  applyListenEngine();
  renderBadges();
}
// How long a command or 🎙 field waits after a phrase for more words. Server speech already cut the phrase at
// a pause (and took a moment to answer), so it waits less than the browser's live words need.
const afterPhraseMs = () => (serverListening() ? 1500 : 3000);
const serverDictatedKey = () => (state.config.serverSpeech === 'wispr-flow' ? 'wispr-flow-api' : state.config.serverSpeech === 'sarvam' ? 'sarvam' : 'open-model');

const DICTATED_WITH = {
  'wispr-flow': 'Wispr Flow + ClinVox',
  'wispr-flow-api': 'the Wispr Flow API + ClinVox',
  sarvam: 'Sarvam speech + ClinVox',
  'open-model': "the clinic's own speech model + ClinVox",
};

async function toggleServerRecording(btn) {
  const reset = () => { btn.disabled = false; btn.setAttribute('aria-pressed', 'false'); btn.textContent = `🎙 Record with ${SERVER_SPEECH[state.config.serverSpeech]}`; };
  if (state.serverRec) {
    const rec = state.serverRec;
    state.serverRec = null;
    btn.disabled = true;
    btn.textContent = '… Transcribing';
    try {
      const audio = await rec.stop();
      if (!audio) { toast('Nothing was recorded.', 'info'); return; }
      const out = await transcribeAudio(audio, state.language);
      const ta = $('#transcript');
      if (!ta) return;
      const { text, ended } = stripEndPhrase(`${ta.value.trim()} ${out.text || ''}`.trim());
      ta.value = text;
      state.transcript = text;
      state.serverDictated = serverDictatedKey();
      if (ended && text.trim()) runExtraction();
    } catch (err) {
      toast(err?.message || 'Server speech failed: use the mic or Wispr Flow.', 'warn');
    } finally {
      reset();
    }
    return;
  }
  if (state.listener) stopListening();
  try {
    const rec = new WavRecorder();
    await rec.start();
    state.serverRec = rec;
    btn.setAttribute('aria-pressed', 'true');
    btn.textContent = '■ Stop and transcribe';
  } catch {
    toast('Could not open the microphone.', 'warn');
  }
}

function setFlowMode(on) {
  state.settings.flowMode = Boolean(on);
  saveSettings(state.settings);
  const b = $('#btn-flow');
  if (b) { b.setAttribute('aria-pressed', String(state.settings.flowMode)); b.textContent = `⌨ ${state.settings.flowMode ? 'Wispr Flow is on' : 'Dictate with Wispr Flow'}`; }
  const help = $('#flow-status');
  if (help) help.hidden = !state.settings.flowMode;
  if (state.settings.flowMode) {
    if (state.listener) stopListening();
    $('#transcript')?.focus();
    toast('Wispr Flow on: dictate into the box with your Flow shortcut.', 'info');
  }
}

let flowTimer = null;
function flowTyped(ta) {
  clearTimeout(flowTimer);
  // Flow pastes a whole phrase at once; wait for it to settle, then look for "done" at the end.
  flowTimer = setTimeout(() => {
    const { text, ended } = stripEndPhrase(ta.value);
    if (!ended || state.view !== 'capture') return;
    ta.value = text;
    state.transcript = text;
    if (text.trim()) runExtraction();
  }, 700);
}

function bindFlowCommand() {
  const box = $('#flow-cmd');
  if (!box) return;
  let t = null;
  const run = () => {
    clearTimeout(t);
    const text = box.value.trim();
    if (!text) return;
    box.value = '';
    handleVoiceInput(text);
  };
  box.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } };
  // A phrase pasted by Flow runs by itself once it settles; letters typed one by one wait for Enter.
  box.oninput = (e) => { clearTimeout(t); if (state.settings.flowMode && (e.inputType === 'insertFromPaste' || (e.data || '').length > 3)) t = setTimeout(run, 900); };
}

// ---------- explaining the prescription to the patient (patient.js) ----------
// Read aloud in Telugu, Hindi or English from fixed sentences, then one teach-back question ("How many times a
// day will you take Metformin?"). The patient answers by voice (or the nurse types it); the result is saved on the
// visit and printed. Two wrong answers end it with "ask the doctor or nurse".
const explainLang = () => ($('#explain-lang')?.value in PATIENT_LANGS ? $('#explain-lang').value : 'en');

function renderExplainLines(rec, lang) {
  if (!$('#explain-lines')) return;
  $('#explain-lines').innerHTML = explainLines(rec, lang).map((l, i) => `<li data-line="${i}">${esc(l.text)}</li>`).join('');
  const q = teachBackQuestion(rec, lang);
  $('#explain-q').textContent = q ? `Question for the patient: ${q.text}` : 'No question to ask: every medicine here is only when needed.';
  const v = voiceStatus(PATIENT_LANGS[lang].speech);
  $('#explain-voice').textContent = v === 'no'
    ? `This browser has no ${PATIENT_LANGS[lang].label} voice, so it may sound wrong. Microsoft Edge or an Android phone usually has one; the text is on screen either way.`
    : '';
}

function openPanel(name) {
  const box = $(`#${name}`);
  const btn = $(`#btn-${name}`);
  if (!box || !btn) return;
  box.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
}

function bindExplain(rec) {
  const btn = $('#btn-explain');
  const box = $('#explain');
  if (!btn || !box) return;
  $('#explain-lang').value = rec.teachBack?.lang in PATIENT_LANGS ? rec.teachBack.lang : cardLangFor(rec); // the intake's language
  renderExplainLines(rec, explainLang());
  $('#explain-lang').onchange = () => { state.teach = null; renderExplainLines(rec, explainLang()); };
  btn.onclick = () => {
    box.hidden = !box.hidden;
    btn.setAttribute('aria-expanded', String(!box.hidden));
    if (!box.hidden) renderExplainLines(rec, explainLang()); // voices may have loaded since
  };
  $('#btn-explain-go').onclick = () => explainToPatient(rec.id);
  const typed = () => typedTeachBack(rec.id, $('#explain-answer').value);
  $('#btn-explain-check').onclick = typed;
  $('#explain-answer').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); typed(); } };
}

// Speak and wait until it has been said (with a time limit, as some engines never report the end).
function say(text, lang) {
  return new Promise((resolve) => {
    if (!text) { resolve(); return; }
    const t = setTimeout(resolve, Math.max(4000, text.length * 120));
    speak(text, { lang, onEnd: () => { clearTimeout(t); resolve(); } });
  });
}

// One answer from the patient, in their language ('' when nothing was heard).
function listenOnce(lang, ms = 9000) {
  return new Promise((resolve) => {
    let heard = '';
    let timer = null;
    const listener = new Listener({
      lang,
      continuous: false,
      processLocally: speechMode() === 'local',
      onInterim: (t) => { if (t && $('#explain-answer')) $('#explain-answer').value = t; },
      onFinal: (t) => { heard = t || heard; if (heard.trim()) listener.stop(); },
      onEnd: () => { clearTimeout(timer); state.patientVoice = null; resolve(heard.trim()); },
      onError: (code) => { const msg = speechErrorMessage(code); if (msg && code !== 'no-speech') toast(msg, 'warn'); },
    });
    state.patientVoice = listener;
    timer = setTimeout(() => listener.stop(), ms);
    if (!listener.start()) { clearTimeout(timer); state.patientVoice = null; resolve(''); }
  });
}

function showTeachResult(html) { if ($('#explain-result')) $('#explain-result').innerHTML = html; }

function markLine(i) {
  document.querySelectorAll('#explain-lines li').forEach((li) => li.classList.toggle('is-saying', Number(li.dataset.line) === i));
}

// Checks one answer (spoken or typed), records it and says the reply. Returns the result.
async function answerTeachBack(rec, q, lang, heard) {
  const res = checkTeachBack(heard, q);
  if (!state.teach || state.teach.id !== rec.id || state.teach.lang !== lang) state.teach = { id: rec.id, lang, tries: [] };
  if (res.value != null) state.teach.tries.push({ heard, ...res });
  const reply = teachBackReply(res, q, lang);
  showTeachResult(`<p class="explain-heard">Heard: “${esc(heard)}”</p><p class="teach-${res.correct ? 'ok' : res.value == null ? 'check' : 'stop'}">${res.correct ? '✓' : res.value == null ? '⚠' : '✗'} ${esc(reply)}</p>`);
  await say(reply, PATIENT_LANGS[lang].speech);
  return res;
}

async function saveTeachBack(id, q, lang) {
  const rec = state.visits.find((v) => v.id === id);
  if (!rec || !state.teach) return;
  const tb = teachBackRecord(q, lang, state.teach.tries);
  try {
    const saved = await saveVisit({ ...rec, teachBack: tb });
    const at = state.visits.findIndex((x) => x.id === saved.id);
    if (at >= 0) state.visits[at] = saved;
    const line = $('#rx-teachback');
    if (line) { line.textContent = teachBackSummary(saved.teachBack || tb); line.hidden = false; }
  } catch {
    toast('Could not save the teach-back result.', 'warn');
  }
  showTeachResult(`<p class="teach-${tb.understood ? 'ok' : 'stop'}">${tb.understood ? '✓' : '✗'} ${esc(teachBackSummary(tb))}</p>`);
}

async function explainToPatient(id) {
  if (state.explaining) return;
  const rec = state.visits.find((v) => v.id === id);
  if (!rec) return;
  const lang = explainLang();
  const voice = PATIENT_LANGS[lang].speech;
  const go = $('#btn-explain-go');
  state.explaining = true;
  state.teach = { id, lang, tries: [] };
  if (go) { go.disabled = true; go.textContent = '● Explaining…'; }
  try {
    stopSpeaking();
    if (state.hf?.wake) { stopWake(); await waitForIdle(); }
    renderExplainLines(rec, lang);
    const lines = explainLines(rec, lang);
    showTeachResult('<p class="small">Explaining…</p>');
    for (let i = 0; i < lines.length; i += 1) { markLine(i); await say(lines[i].text, voice); }
    markLine(-1);
    const q = teachBackQuestion(rec, lang);
    if (!q) { await saveTeachBack(id, null, lang); return; }
    if (!micAvailable()) {
      await say(q.text, voice);
      showTeachResult('<p class="small">The live microphone is off: type the patient\'s answer below.</p>');
      return;
    }
    let wrong = 0;
    let unheard = 0;
    for (;;) {
      await say(q.text, voice);
      showTeachResult('<p class="small">● Listening for the patient\'s answer…</p>');
      const heard = await listenOnce(voice);
      if (!heard) {
        unheard += 1;
        if (unheard >= 2) { showTeachResult('<p class="small">No answer heard. Type it below, or tap ▶ to try again.</p>'); return; }
        await say(teachBackReply({ value: null }, q, lang), voice);
        continue;
      }
      const res = await answerTeachBack(rec, q, lang, heard);
      if (res.correct) break;
      if (res.value == null) { unheard += 1; if (unheard >= 2) break; continue; }
      wrong += 1;
      if (wrong >= 2) break;
      const again = lines.findIndex((l) => l.medIndex === q.medIndex);
      if (again >= 0) { markLine(again); await say(lines[again].text, voice); markLine(-1); }
    }
    if (state.teach.tries.length) {
      const understood = state.teach.tries.some((t) => t.correct);
      await say(closingLine(understood, lang), voice);
      await saveTeachBack(id, q, lang);
    }
  } finally {
    state.explaining = false;
    if (go) { go.disabled = false; go.textContent = '▶ Explain and ask'; }
    scheduleWake(300);
  }
}

async function typedTeachBack(id, text) {
  const rec = state.visits.find((v) => v.id === id);
  if (!rec || !String(text || '').trim()) return;
  const lang = explainLang();
  const q = teachBackQuestion(rec, lang);
  if (!q) return;
  const res = await answerTeachBack(rec, q, lang, String(text).trim());
  if (res.value != null) await saveTeachBack(id, q, lang);
}

// ---------- pharmacist check (dispense.js) ----------
// The pharmacist says the medicine they picked ("Olvance 20"); a sound-alike brand, a shared brand or a wrong
// strength is stopped before it reaches the patient.
const DISPENSE_LEVEL = { ok: '✓', check: '⚠', stop: '✗' };
function renderDispense(res) {
  if (res.verdict === 'empty') return `<p class="dispense-item dispense-check">⚠ ${esc(res.speech)}</p>`;
  const items = res.items.map((x) => `<p class="dispense-item dispense-${x.level}">${DISPENSE_LEVEL[x.level]} ${esc(x.message)}</p>`).join('');
  const pending = res.pending.length ? `<p class="small">Still to hand over: ${esc(res.pending.join('; '))}</p>` : (res.verdict === 'ok' ? '<p class="small">Everything on the prescription has been checked.</p>' : '');
  return items + pending;
}
function bindDispense(rec) {
  const btn = $('#btn-dispense');
  const box = $('#dispense');
  if (!btn || !box) return;
  btn.onclick = () => {
    box.hidden = !box.hidden;
    btn.setAttribute('aria-expanded', String(!box.hidden));
    if (!box.hidden) $('#dispense-text').focus();
  };
  const run = (text) => {
    const res = checkDispense(rec, text);
    $('#dispense-result').innerHTML = renderDispense(res);
    speak(res.speech);
  };
  $('#btn-dispense-check').onclick = () => run($('#dispense-text').value);
  $('#dispense-text').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); run(e.target.value); } };
  const mic = $('#btn-dispense-mic');
  if (mic) mic.onclick = () => dispenseByVoice(mic, (t) => { $('#dispense-text').value = t; run(t); });
}
async function dispenseByVoice(btn, onText) {
  if (state.dispenseVoice) { state.dispenseVoice.stop(); return; }
  stopSpeaking();
  // Hands-free may be listening for "ClinVox": stop it first, so only one microphone is ever open.
  if (state.hf?.wake) { stopWake(); await waitForIdle(); }
  let heard = '';
  const listener = new Listener({
    lang: state.language,
    processLocally: speechMode() === 'local',
    onStart: () => { btn.classList.add('is-on'); btn.textContent = '● Listening…'; },
    onInterim: (t) => { if (t) $('#dispense-text').value = t; },
    onFinal: (t) => { heard = t || heard; if (heard.trim()) listener.stop(); },
    onEnd: () => {
      state.dispenseVoice = null;
      btn.classList.remove('is-on');
      btn.textContent = '🎙 Speak';
      scheduleWake(300); // hands-free (if on) listens for "ClinVox" again
      if (heard.trim()) onText(heard.trim()); else toast('Nothing heard.', 'info');
    },
    onError: (code) => { const msg = speechErrorMessage(code); if (msg) toast(msg, 'warn'); },
  });
  state.dispenseVoice = listener;
  if (!listener.start()) { state.dispenseVoice = null; toast('Could not start the microphone.', 'warn'); scheduleWake(300); }
}

function bindRxRest(rec, s, p, when) {
  $('#btn-all').onclick = () => show('home');
  bindDispense(rec);
  bindExplain(rec);
  const printBtn = $('#btn-print');
  if (printBtn) printBtn.onclick = () => {
    window.print();
    const a = apptForVisit(rec.id);
    if (a) updateAppointment(a.id, { printed: true }).then(() => refreshClinic()).catch(() => {});
  };
  $('#btn-copy').onclick = async () => {
    const ok = await copyText(buildRxText(rec, s));
    toast(ok ? 'Prescription copied as text.' : 'Copy failed: select and copy manually.', ok ? 'ok' : 'error');
  };
  $('#btn-fhir').onclick = () => {
    const slug = (p.name || 'patient').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'patient';
    download(`clinvox-${slug}-${localDate(when)}.fhir.json`, JSON.stringify(toFhirBundle(rec, s), null, 2), 'application/fhir+json');
    toast('FHIR R4 bundle downloaded.', 'ok');
  };
}

// ---------- talking prescription: the patient's language ----------
// The patient's language: chosen on this screen, else the language of the nurse's intake, else this desk's.
function cardLangFor(rec) {
  const chosen = state.rxLang?.[rec.id];
  if (chosen) return chosen;
  const a = apptForVisit(rec.id);
  return shortLang(a?.language || rec.intakeLanguage || rec.language || state.settings.language);
}

const doseCount = (n) => (n === 0.25 ? '¼' : n === 0.5 ? '½' : n === 1.5 ? '1½' : n === 2.5 ? '2½' : String(n));
const SLOT_ICONS = ['☀️', '🌤️', '🌇', '🌙'];
const PC_HEAD = {
  en: { title: 'How to take your medicines', med: 'Medicine', food: 'Food', days: 'How long', scan: 'Scan with any phone to hear this in Hindi, Telugu or English' },
  hi: { title: 'दवा कैसे लें', med: 'दवा', food: 'खाना', days: 'कितने दिन', scan: 'किसी भी फ़ोन से स्कैन करें और हिंदी, तेलुगु या अंग्रेज़ी में सुनें' },
  te: { title: 'మందులు ఎలా వేసుకోవాలి', med: 'మందు', food: 'భోజనం', days: 'ఎన్ని రోజులు', scan: 'ఏ ఫోన్‌తోనైనా స్కాన్ చేసి తెలుగు, హిందీ లేదా ఇంగ్లీష్‌లో వినండి' },
};
const qrBase = () => state.settings.publicUrl || location.origin;

// Printed under the prescription: a timetable in the patient's language (icons for morning / afternoon /
// evening / night) and the QR code that opens the talking prescription on a phone.
function patientCardHTML(rec, lang) {
  if (!(rec.medications || []).length) return '';
  const p = patientInstructions(rec, lang);
  const h = PC_HEAD[lang] || PC_HEAD.en;
  const rows = p.medicines.map((m) => {
    const s = m.schedule;
    const x = m.parts;
    const when = s.mode === 'slots' && !s.hours
      ? p.slotNames.map((_, k) => `<td class="pc-slot ${s.slots[k] ? 'on' : ''}">${s.slots[k] ? esc(doseCount(s.slots[k])) : '–'}</td>`).join('')
      : `<td colspan="4" class="pc-mode">${esc([x.amount, x.when].filter(Boolean).join(', '))}</td>`;
    return `<tr><td><strong>${esc(m.drug)}</strong>${s.amount.kind !== 'tablet' && s.mode === 'slots' && !s.hours ? `<br><small>${esc(x.amount)}</small>` : ''}</td>${when}<td>${esc(x.food)}</td><td>${esc(x.durationShort)}</td></tr>`;
  }).join('');
  let qr = '';
  try { qr = qrSvg(listenUrl(qrBase(), rec, { clinicName: state.settings.clinicName, lang }), { label: 'Talking prescription QR code' }); } catch { qr = ''; }
  const local = /^https?:\/\/(?:localhost|127\.|\[::1\])/.test(qrBase());
  return `<section class="pc" lang="${lang}">
      <div class="pc-main">
        <h3>${esc(h.title)}</h3>
        <table class="pc-grid">
          <thead><tr><th>${esc(h.med)}</th>${p.slotNames.map((n, k) => `<th><span aria-hidden="true">${SLOT_ICONS[k]}</span> ${esc(n)}</th>`).join('')}<th>🍽 ${esc(h.food)}</th><th>${esc(h.days)}</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        ${p.advice.length ? `<p class="pc-advice">${esc(p.advice.join(' '))}</p>` : ''}
        ${p.review ? `<p class="pc-review">📅 ${esc(p.review)}</p>` : ''}
      </div>
      ${qr ? `<figure class="pc-qr">${qr}<figcaption>🔊 ${esc(h.scan)}</figcaption></figure>` : ''}
    </section>
    ${local && qr ? '<p class="pc-note no-print">ⓘ The QR code points to this computer (localhost), so phones cannot open it. Set the clinic\'s network address in ⚙ Settings.</p>' : ''}`;
}

// ---------- settings ----------
function openSettings() {
  const s = state.settings;
  const c = state.config;
  const dlg = $('#dlg-settings');
  dlg.innerHTML = `
    <form method="dialog" class="settings" id="settings-form">
      <h2>Settings</h2>
      <div class="grid2">
        <label class="f">Clinic name<input name="clinicName" value="${esc(s.clinicName)}"></label>
        <label class="f">Clinic address<input name="clinicAddress" value="${esc(s.clinicAddress)}"></label>
        <label class="f">Doctor name<input name="doctorName" value="${esc(s.doctorName)}"></label>
        <label class="f">Registration no.<input name="registrationNo" value="${esc(s.registrationNo)}"></label>
        <label class="f">Default language<select name="language">${LANGS.map((l) => `<option value="${l.code}" ${l.code === s.language ? 'selected' : ''}>${l.label}</option>`).join('')}</select></label>
      </div>
      <label class="tick"><input type="checkbox" name="autoReadBack" ${s.autoReadBack ? 'checked' : ''}> Read the record back automatically</label>
      <label class="tick"><input type="checkbox" name="listenAfterReadBack" ${s.listenAfterReadBack ? 'checked' : ''}> Listen for “Confirm” after the read-back</label>
      <label class="tick"><input type="checkbox" name="allowCloudSpeech" ${s.allowCloudSpeech ? 'checked' : ''}> Use the browser's cloud speech service when on-device speech is not available</label>
      ${SERVER_SPEECH[c.serverSpeech] ? `<label class="tick tick-wrap"><input type="checkbox" name="listenWithServer" ${listenWithServer() ? 'checked' : ''}> Listen with ${esc(SERVER_SPEECH[c.serverSpeech])}: intake, consultation, review commands and the 🎙 buttons (each phrase goes through this ClinVox server; the wake word “ClinVox” stays on the browser's speech)</label>` : ''}
      <label class="tick tick-wrap"><input type="checkbox" name="handsFree" ${s.handsFree ? 'checked' : ''}> Hands-free mode: “ClinVox, next patient” (doctor) or “ClinVox, new patient” (nurse) starts a dictation, “done” finishes it</label>
      <fieldset class="settings-group">
        <legend>📢 Calling tokens and the talking prescription</legend>
        <label class="f">Call tokens aloud on this screen<select name="callTokens">
          <option value="" ${s.callTokens == null ? 'selected' : ''}>Automatic (nurse desk: on, doctor: off)</option>
          <option value="on" ${s.callTokens === true ? 'selected' : ''}>On</option>
          <option value="off" ${s.callTokens === false ? 'selected' : ''}>Off</option></select></label>
        <p class="muted small">Tokens are called in the patient's language first, then in:</p>
        <div class="tick-row">${Object.entries(LANG_NAMES).map(([k, n]) => `<label class="tick"><input type="checkbox" name="announceLangs" value="${k}" ${(s.announceLangs || ['en']).includes(k) ? 'checked' : ''}> ${n}</label>`).join('')}</div>
        <label class="f">Address for the prescription QR code<input name="publicUrl" value="${esc(s.publicUrl || '')}" placeholder="${esc(location.origin)}"></label>
        <p class="muted small">Phones open the talking prescription at this address. Use the clinic's network or internet address (not localhost), e.g. http://192.168.1.20:3000.</p>
      </fieldset>
      <p class="muted small">Speech now: ${{ server: `${esc(SERVER_SPEECH[c.serverSpeech] || 'server speech')} through this ClinVox server`, local: 'on-device, audio never leaves this computer', cloud: 'browser cloud service', off: 'off (type or Wispr Flow)' }[speechMode()]}. Turn ${SERVER_SPEECH[c.serverSpeech] ? 'both options' : 'the option'} off to guarantee audio is never sent to a cloud service.</p>
      <p class="muted small">🖨 Printing uses this computer's printer (A5 prescription). To print with no dialog after “save and print”, start Chrome with <code>--kiosk-printing</code>: it then prints straight to the default printer.</p>
      <div class="ai-box ${c.llmEnabled ? 'on' : ''}">
        <strong>AI extraction: ${c.llmEnabled ? `on (${esc(c.model)} via ${esc(c.provider)})` : 'key not set'}</strong>
        <p>${c.llmEnabled
          ? 'Transcripts (never audio) are sent to the AI model. If it fails, the on-device parser takes over.'
          : 'Everything works without a key: extraction runs on this device. To try an AI model, put <code>LLM_API_KEY</code> (plus <code>LLM_BASE_URL</code> and <code>LLM_MODEL</code> if needed) in a <code>.env</code> file and run <code>docker compose up</code> again.'}</p>
      </div>
      <div class="actions">
        <button class="btn btn-ghost" value="cancel" type="submit">Cancel</button>
        <button class="btn btn-primary" value="save" type="submit">Save</button>
      </div>
    </form>`;
  dlg.onclose = () => {
    if (dlg.returnValue !== 'save') return;
    const fd = new FormData($('#settings-form'));
    state.settings = {
      ...state.settings,
      clinicName: String(fd.get('clinicName') || '').trim() || 'Clinic',
      clinicAddress: String(fd.get('clinicAddress') || '').trim(),
      doctorName: String(fd.get('doctorName') || '').trim(),
      registrationNo: String(fd.get('registrationNo') || '').trim(),
      language: String(fd.get('language') || 'en-IN'),
      autoReadBack: fd.get('autoReadBack') === 'on',
      listenAfterReadBack: fd.get('listenAfterReadBack') === 'on',
      allowCloudSpeech: fd.get('allowCloudSpeech') === 'on',
      callTokens: { on: true, off: false }[fd.get('callTokens')] ?? null,
      announceLangs: fd.getAll('announceLangs').map(String),
      publicUrl: String(fd.get('publicUrl') || '').trim().replace(/\/+$/, ''),
      ...(SERVER_SPEECH[c.serverSpeech] ? { listenWith: fd.get('listenWithServer') === 'on' ? 'server' : 'browser' } : {}),
    };
    state.language = state.settings.language;
    saveSettings(state.settings);
    applyListenEngine();
    renderBadges();
    refreshSpeechStatus();
    stopWake(); // the language or speech service may have changed: the wake listener restarts with them
    if ((fd.get('handsFree') === 'on') !== Boolean(state.settings.handsFree)) setHandsFree(fd.get('handsFree') === 'on');
    else syncWake();
    if (state.view === 'capture') updateMicUI();
    toast('Settings saved.', 'ok');
    if (state.view === 'rx') renderRx();
  };
  dlg.returnValue = '';
  dlg.showModal();
}

// ---------- global events ----------
function bindGlobal() {
  $('#brand').onclick = (e) => { e.preventDefault(); show('home'); };
  $('#btn-settings').onclick = openSettings;
  $('#btn-handsfree').onclick = () => setHandsFree(!state.settings.handsFree);
  $('#btn-engine').onclick = () => setListenEngine(listenWithServer() ? 'browser' : 'server');
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-engine]');
    if (b && b.dataset.engine !== (listenWithServer() ? 'server' : 'browser')) setListenEngine(b.dataset.engine);
  });
  document.addEventListener('visibilitychange', syncWake); // hands-free: pause while hidden, resume when visible
  $('#btn-role').onclick = () => {
    state.role = null;
    state.settings = { ...state.settings, role: null };
    saveSettings(state.settings);
    renderRoleButton();
    show('home');
  };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { stopSpeaking(); stopListening(true); stopCommandListening(); }
    if (e.code !== 'Space' || e.repeat || (state.view !== 'capture' && state.view !== 'review')) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (['textarea', 'input', 'select', 'button'].includes(tag) || e.target.isContentEditable || $('#dlg-settings').open) return;
    e.preventDefault();
    state.spaceHeld = true;
    if (state.view === 'review') listenForCommand(); else startListening();
  });
  document.addEventListener('keyup', (e) => {
    if (e.code !== 'Space' || !state.spaceHeld) return;
    e.preventDefault();
    state.spaceHeld = false;
    if (state.view === 'review') finishCommandListening(); else stopListening();
  });
  if (synthesisSupported()) window.speechSynthesis.getVoices(); // warm up the voice list
}

async function init() {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    if (res.ok) state.config = { ...state.config, ...(await res.json()) };
  } catch { /* served as static files: no AI, on-device parser only */ }
  // The clinic store needs the ClinVox server; opened as plain files, this device keeps its own records.
  if (!state.config.clinicStore) useLocalStore();
  applyListenEngine();
  await refreshClinic({ quiet: false });
  try {
    const moved = await migrateLocalVisits();
    if (moved) { toast(`${moved} earlier visit(s) from this browser moved to the clinic records.`, 'ok'); await refreshClinic(); }
  } catch { /* keep them in the browser and try next time */ }
  renderBadges();
  renderRoleButton();
  renderHandsFree();
  bindGlobal();
  show('home');
  refreshSpeechStatus();
  if (state.draft) toast('An unsaved draft was restored. Open it from the queue screen.', 'info');
  // Keep the queue live: the nurse's new patients appear on the doctor's screen within a few seconds.
  setInterval(() => { if (document.visibilityState === 'visible') refreshClinic(); }, 4000);
  setInterval(handsFreeTick, 700);
  setInterval(pumpAnnouncements, 1000); // announcements wait for a free moment (no open microphone)
}

init();
