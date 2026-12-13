// Listening through server speech (server-listen.js): phrases found in the microphone by loudness, sent one by one
// to the engine, and given back to speech.js's Listener exactly like the browser's recogniser gives them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vad, serverRecognition } from '../public/js/server-listen.js';
import { Listener, setServerRecognition, recognitionsLive, speechErrorMessage, recognitionSupported } from '../public/js/speech.js';

const RATE = 16000;
const FRAME = 1024; // what the browser hands over each time (64 ms at 16 kHz)
/** Audio described as [[seconds, loud?], …], cut into browser-sized frames. */
function frames(parts) {
  const out = [];
  let n = 0;
  for (const [sec, loud] of parts) {
    const len = Math.round(sec * RATE);
    const b = new Float32Array(len);
    for (let i = 0; i < len; i++) b[i] = loud ? 0.2 * Math.sin((2 * Math.PI * 220 * (n + i)) / RATE) : 0.0005 * Math.sin(i);
    n += len;
    for (let i = 0; i < b.length; i += FRAME) out.push(b.subarray(i, i + FRAME));
  }
  return out;
}
const phrases = (vad, fs) => fs.flatMap((f) => vad.push(f)).filter((e) => e.type === 'phrase').map((e) => e.samples.length / RATE);

test('phrases are cut at the pauses, with a little audio before each', () => {
  const got = phrases(new Vad(), frames([[1, false], [1.5, true], [1, false], [1, true], [1, false]]));
  assert.equal(got.length, 2);
  // the phrase, the 0.3 s before it and the 0.8 s of quiet that ended it
  assert.ok(got[0] > 2.4 && got[0] < 2.9, `first ${got[0]}`);
  assert.ok(got[1] > 1.9 && got[1] < 2.4, `second ${got[1]}`);
});

test('a click is not a phrase; a long phrase is cut before the engine limit and nothing is lost', () => {
  assert.deepEqual(phrases(new Vad(), frames([[1, false], [0.08, true], [2, false]])), []);
  const vad = new Vad();
  const got = phrases(vad, frames([[0.5, false], [32, true], [1, false]]));
  assert.equal(got.length, 2);
  assert.ok(got[0] <= 25.1, `first piece ${got[0]}`);
  assert.ok(Math.abs(got[0] + got[1] - (32 + 0.3 + 0.8)) < 0.3, `total ${got[0] + got[1]}`);
});

test('a phrase still being spoken when the listener stops is kept', () => {
  const vad = new Vad();
  for (const f of frames([[0.5, false], [1, true]])) vad.push(f);
  const ev = vad.flush();
  assert.equal(ev.length, 1);
  assert.ok(ev[0].samples.length / RATE > 1);
});

// A fake microphone: the browser APIs server-listen.js uses, driven by hand.
let node = null;
globalThis.navigator ??= {};
globalThis.navigator.mediaDevices = { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) };
globalThis.window = globalThis.window || globalThis;
globalThis.window.AudioContext = class {
  constructor() { this.sampleRate = RATE; this.state = 'running'; this.destination = {}; }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createScriptProcessor() { node = { connect() {}, disconnect() {} }; return node; }
  close() { return Promise.resolve(); }
};
const speakInto = (parts) => { for (const f of frames(parts)) node.onaudioprocess({ inputBuffer: { getChannelData: () => f } }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function listen(opts, transcribe) {
  setServerRecognition(serverRecognition(transcribe));
  const log = [];
  let done;
  const ended = new Promise((r) => { done = r; });
  const l = new Listener({
    lang: 'te-IN', ...opts,
    onStart: () => log.push('start'), onInterim: (t) => { if (t && log.at(-1) !== 'interim') log.push('interim'); },
    onFinal: (t) => log.push(`final:${t}`), onError: (c) => log.push(`error:${c}`), onEnd: () => { log.push('end'); done(); },
  });
  return { l, log, ended };
}

test('through Listener: start, "…" while speaking, the text of each phrase in the order spoken, then end', async () => {
  const calls = [];
  // the second phrase comes back first: the text must still be in the spoken order
  const { l, log, ended } = listen({ continuous: true }, async (audio, lang) => {
    calls.push(lang);
    const n = calls.length;
    await sleep(n === 1 ? 60 : 5);
    return { text: n === 1 ? 'ClinVox new patient' : 'Ravi 35 male' };
  });
  assert.equal(recognitionSupported(), true);
  assert.equal(l.start(), true);
  await sleep(10);
  assert.equal(recognitionsLive(), 1);
  speakInto([[0.5, false], [1.2, true], [1, false], [1, true], [1, false]]);
  await sleep(120);
  l.stop();
  await ended;
  assert.deepEqual([log[0], log[1], log.at(-1)], ['start', 'interim', 'end']);
  assert.deepEqual(log.filter((x) => x.startsWith('final')), ['final:ClinVox new patient', 'final:Ravi 35 male']);
  assert.deepEqual(calls, ['te-IN', 'te-IN']);
  assert.equal(recognitionsLive(), 0);
});

test('stop() while someone is speaking sends that phrase first; abort() drops it', async () => {
  let a = listen({ continuous: true }, async () => ({ text: 'add complaint knee pain' }));
  a.l.start(); await sleep(10);
  speakInto([[0.4, false], [1, true]]);
  a.l.stop();
  await a.ended;
  assert.ok(a.log.includes('final:add complaint knee pain'), a.log.join());
  assert.equal(a.log.at(-1), 'end');

  let called = 0;
  a = listen({ continuous: true }, async () => { called++; return { text: 'never' }; });
  a.l.start(); await sleep(10);
  speakInto([[0.4, false], [1, true]]);
  a.l.abort();
  await a.ended;
  assert.equal(called, 0);
  assert.ok(!a.log.some((x) => x.startsWith('final')), a.log.join());
});

test('one phrase without "continuous", like the browser; engine errors are reported, not fatal', async () => {
  let a = listen({ continuous: false }, async () => ({ text: 'print' }));
  a.l.start(); await sleep(10);
  speakInto([[0.4, false], [1, true], [1, false], [1, true], [1, false]]);
  await a.ended;
  assert.deepEqual(a.log.filter((x) => x.startsWith('final')), ['final:print']);

  a = listen({ continuous: true }, async () => { throw new Error('Sarvam refused the API key: check SARVAM_API_KEY.'); });
  a.l.start(); await sleep(10);
  speakInto([[0.4, false], [1, true], [1, false]]);
  await sleep(30);
  a.l.stop();
  await a.ended;
  assert.ok(a.log.includes('error:server-speech'), a.log.join());
  assert.match(speechErrorMessage('server-speech'), /refused the API key/);
  setServerRecognition(null);
});

// What Sarvam actually wrote for the hands-free test phrases (spoken by Sarvam's own voice), run through ClinVox.
import { parseWake, parseCommand, parseTranscript } from '../public/js/parser.js';

test('Sarvam transcripts of the hands-free phrases do what was said', () => {
  assert.equal(parseWake('Clinvox, New PATIENT.', { role: 'nurse' })?.intent, 'intake');
  assert.equal(parseWake('Clinwalks Max Patient.', { role: 'doctor' })?.intent, 'next'); // "next" heard as "max"
  assert.equal(parseWake('Clinvox Maxpatient.', { role: 'doctor' })?.intent, 'next'); // and the words run together
  assert.equal(parseWake('clinvox nextpatient', { role: 'doctor' })?.intent, 'next');
  assert.equal(parseWake('ClinVox max', { role: 'doctor' }), null); // "max" alone is not "next"
  const intake = parseTranscript('Ravikumar 35Male, FEVER For 2 Days, BP 130/80', { intake: true });
  assert.equal(intake.patient.name, 'Ravikumar');
  assert.deepEqual(intake.complaints, [{ symptom: 'Fever', durationDays: 2 }]);
  assert.deepEqual(intake.findings, ['BP 130/80 mmHg']);
  const rec = { kind: 'intake', patient: intake.patient, complaints: intake.complaints, findings: intake.findings, medications: [], advice: [], notes: '' };
  assert.equal(parseCommand('Send to the doctor.', rec).type, 'confirm');
  const rx = parseTranscript('Paracetamol 650mg three Times A Day For three DAYS.', { expectName: false });
  assert.deepEqual(rx.medications.map((m) => [m.drug, m.strength, m.frequency, m.durationDays]), [['Paracetamol', 650, 'three times daily', 3]]);
  // and the words run together again: "For ThreeDays"
  const glued = parseTranscript('Paracetamol 650MG Three Times A Day For ThreeDays.', { expectName: false });
  assert.deepEqual(glued.medications.map((m) => [m.drug, m.strength, m.frequency, m.durationDays]), [['Paracetamol', 650, 'three times daily', 3]]);
  assert.deepEqual(parseTranscript('cough twoweeks', { expectName: false }).complaints, [{ symptom: 'Cough', durationDays: 14 }]);
  assert.deepEqual(parseTranscript('Ravikumar 35 Male, FEVER For 2 Days, BP 130By 80,').findings, ['BP 130/80 mmHg']);
});
