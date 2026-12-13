// Server-side speech: the clinic's server turns recorded audio (16 kHz WAV) into text with
//   - the Wispr Flow API (WISPR_FLOW_API_KEY; Flow gives API access to approved organisations only),
//   - Sarvam's speech-to-text REST API (SARVAM_API_KEY; models trained on Indian languages and mixed speech), or
//   - the clinic's own open-source model behind ASR_URL (e.g. EkaCare's Parrotlet-A, AI4Bharat
//     IndicConformer or Whisper on a GPU box in the clinic; see tools/asr-server.md for the contract).
// Off by default: with none set, /api/transcribe answers 501 and the app uses Chrome or Flow dictation.
// Flow and the open model get the demo formulary's drug and brand names as vocabulary hints, so "Olvance" is not
// heard as "all of us". Sarvam takes up to 30 seconds a request, so longer dictations go in pieces cut at pauses.
import http from 'node:http';
import https from 'node:https';
import { FORMULARY } from './public/js/clinical.js';

const FLOW_URL = 'https://platform-api.wisprflow.ai/api/v1/dash/api';
const SARVAM_URL = 'https://api.sarvam.ai/speech-to-text';
const TIMEOUT_MS = 30000;
export const MAX_AUDIO_BYTES = 12 * 1024 * 1024; // about 6 minutes of 16 kHz mono WAV, Flow's own limit
export const SARVAM_MAX_SECONDS = 28; // Sarvam's REST endpoint takes up to 30 seconds per request
const SARVAM_PARALLEL = 3; // pieces sent at once

/** Which server speech engine is configured: 'wispr-flow' | 'sarvam' | 'open-model' | null. */
export function speechProvider(env = process.env) {
  if (env.WISPR_FLOW_API_KEY) return 'wispr-flow';
  if (env.SARVAM_API_KEY) return 'sarvam';
  if (env.ASR_URL) return 'open-model';
  return null;
}

/** The PCM samples and rate of a 16-bit mono PCM WAV file, or null for anything else. */
export function parseWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return null;
  let fmt = null;
  for (let at = 12; at + 8 <= buf.length;) {
    const id = buf.toString('latin1', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === 'fmt ' && body + 16 <= buf.length) {
      fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === 'data' && fmt) {
      if (fmt.format !== 1 || fmt.channels !== 1 || fmt.bits !== 16 || !fmt.sampleRate) return null;
      const end = Math.min(buf.length, body + size);
      return { sampleRate: fmt.sampleRate, pcm: buf.subarray(body, end - ((end - body) % 2)) };
    }
    at = body + size + (size % 2);
  }
  return null;
}

/** A 16-bit mono PCM WAV file around raw samples. */
export function wavFile(pcm, sampleRate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8, 'latin1');
  h.write('fmt ', 12, 'latin1'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36, 'latin1'); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/**
 * Splits 16-bit PCM into pieces of at most maxSeconds. Each cut goes in the middle of the quietest 100 ms
 * in the 3 seconds before the limit, so a word is not cut in half.
 */
export function splitAtPauses(pcm, sampleRate, maxSeconds = SARVAM_MAX_SECONDS) {
  const max = Math.floor(maxSeconds * sampleRate) * 2;
  const win = Math.max(1, Math.floor(sampleRate / 10)) * 2;
  const look = Math.min(3 * sampleRate * 2, max - win);
  const pieces = [];
  let start = 0;
  while (pcm.length - start > max) {
    let cut = start + max;
    let quietest = Infinity;
    for (let w = start + max - look; w + win <= start + max; w += win) {
      let energy = 0;
      for (let i = w; i < w + win; i += 2) { const s = pcm.readInt16LE(i); energy += s * s; }
      if (energy < quietest) { quietest = energy; cut = w + 2 * Math.floor(win / 4); }
    }
    pieces.push(pcm.subarray(start, cut));
    start = cut;
  }
  pieces.push(pcm.subarray(start));
  return pieces;
}

const sarvamLanguage = (lang, env) => env.SARVAM_LANGUAGE || (/^te/.test(lang || '') ? 'te-IN' : /^hi/.test(lang || '') ? 'hi-IN' : 'en-IN');
const speechError = (message, code, status = 502) => Object.assign(new Error(message), { status, code });

async function sarvamPiece(file, language, env) {
  const form = new FormData();
  form.append('file', new Blob([file], { type: 'audio/wav' }), 'clinvox.wav');
  form.append('language_code', language);
  if (env.SARVAM_MODEL) form.append('model', env.SARVAM_MODEL); // else Sarvam's default model
  if (env.SARVAM_MODE) form.append('mode', env.SARVAM_MODE); // e.g. "codemix" or "translit"
  let res;
  try {
    res = await fetch(env.SARVAM_API_URL || SARVAM_URL, {
      method: 'POST',
      headers: { 'api-subscription-key': env.SARVAM_API_KEY },
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw speechError(`Sarvam could not be reached (${err?.name === 'TimeoutError' ? 'timeout' : err?.cause?.code || err?.message}).`, 'speech_unreachable');
  }
  const json = await res.json().catch(() => null);
  if (res.status === 401 || res.status === 403) throw speechError('Sarvam refused the API key: check SARVAM_API_KEY.', 'speech_failed');
  if (res.status === 429) throw speechError('Sarvam is limiting requests: try again in a moment.', 'speech_failed');
  if (!res.ok || typeof json?.transcript !== 'string') throw speechError(`Sarvam answered ${res.status}.`, 'speech_failed');
  return json.transcript.trim();
}

/** Base64 audio to text with Sarvam, in pieces of under 30 seconds. Returns { text, pieces }. */
async function transcribeSarvam(audio, lang, env) {
  const raw = Buffer.from(audio, 'base64');
  const wav = parseWav(raw);
  let files = [raw];
  if (wav) {
    const minBytes = Math.floor(wav.sampleRate / 4) * 2; // a tail under 0.25 s is not worth a request
    const pieces = splitAtPauses(wav.pcm, wav.sampleRate).filter((p, i, all) => all.length === 1 || p.length >= minBytes);
    files = pieces.map((p) => wavFile(p, wav.sampleRate));
  }
  const language = sarvamLanguage(lang, env);
  const texts = [];
  for (let i = 0; i < files.length; i += SARVAM_PARALLEL) {
    texts.push(...(await Promise.all(files.slice(i, i + SARVAM_PARALLEL).map((f) => sarvamPiece(f, language, env)))));
  }
  return { text: texts.filter(Boolean).join(' ').trim(), pieces: files.length };
}

/** Drug and brand names to bias recognition towards (generic names capitalised, brands as written). */
export function vocabulary() {
  const words = new Set();
  for (const f of FORMULARY) {
    words.add(f.name);
    for (const a of f.aliases || []) if (a.length > 3 && /^[a-z][a-z0-9 -]+$/.test(a)) words.add(a.charAt(0).toUpperCase() + a.slice(1));
  }
  return [...words].slice(0, 300);
}

const LANG2 = (lang) => (/^te/.test(lang || '') ? 'te' : /^hi/.test(lang || '') ? 'hi' : 'en');

/** The request each engine gets: { url, headers, body } (exported for the tests). */
export function buildRequest(provider, { audio, lang }, env = process.env) {
  const language = LANG2(lang);
  if (provider === 'wispr-flow') {
    return {
      url: env.WISPR_FLOW_API_URL || FLOW_URL,
      headers: { Authorization: `Bearer ${env.WISPR_FLOW_API_KEY}`, 'Content-Type': 'application/json' },
      body: {
        audio,
        language: [language],
        context: { app: { type: 'other' }, dictionary_context: vocabulary() },
        // Older form of the same hints; Flow ignores it when `context` is present.
        properties: { language, app_type: 'other', dictionary: vocabulary() },
      },
    };
  }
  if (provider === 'open-model') {
    return {
      url: env.ASR_URL,
      headers: { 'Content-Type': 'application/json', ...(env.ASR_TOKEN ? { Authorization: `Bearer ${env.ASR_TOKEN}` } : {}) },
      body: { audio, language, vocabulary: vocabulary() },
    };
  }
  throw Object.assign(new Error('Server speech is off.'), { status: 501, code: 'speech_not_configured' });
}

function postJson(url, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = Buffer.from(JSON.stringify(body));
    const req = (u.protocol === 'http:' ? http : https).request(u, { method: 'POST', headers: { ...headers, 'Content-Length': data.length }, timeout: TIMEOUT_MS }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json, raw });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('Speech engine timed out'), { code: 'timeout' })));
    req.on('error', reject);
    req.end(data);
  });
}

/** Audio (base64 16 kHz WAV) to text with the configured engine. Returns { text, provider, ms }. */
export async function transcribe({ audio, lang }, env = process.env) {
  const provider = speechProvider(env);
  if (!provider) throw Object.assign(new Error('Server speech is off: set WISPR_FLOW_API_KEY, SARVAM_API_KEY or ASR_URL.'), { status: 501, code: 'speech_not_configured' });
  if (typeof audio !== 'string' || !audio || audio.length > Math.ceil(MAX_AUDIO_BYTES * 4 / 3)) {
    throw Object.assign(new Error('Send base64 16 kHz WAV audio, up to about 6 minutes.'), { status: 400, code: 'audio_required' });
  }
  if (provider === 'sarvam') {
    const t0 = Date.now();
    const { text, pieces } = await transcribeSarvam(audio, lang, env);
    return { text, provider, ms: Date.now() - t0, pieces };
  }
  const { url, headers, body } = buildRequest(provider, { audio, lang }, env);
  const t0 = Date.now();
  const r = await postJson(url, headers, body).catch((err) => {
    throw Object.assign(new Error(`The speech engine could not be reached (${err.code || err.message}).`), { status: 502, code: 'speech_unreachable' });
  });
  if (r.status !== 200 || typeof r.json?.text !== 'string') {
    throw Object.assign(new Error(`The speech engine answered ${r.status}.`), { status: 502, code: 'speech_failed' });
  }
  return { text: r.json.text.trim(), provider, ms: Date.now() - t0 };
}
