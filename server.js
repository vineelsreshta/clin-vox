// ClinVox server: serves the web app and, only if an AI key is configured, proxies AI extraction.
// Zero dependencies. Starts and works without any API key: the browser app falls back to its
// on-device parser and shows "AI key not set".
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { extname, resolve, sep, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { sanitizeRecord, applyRecordPatch, validateRecord, FREQUENCIES } from './public/js/clinical.js';
import { cleanTeachBack } from './public/js/patient.js';
import { speechProvider, transcribe, MAX_AUDIO_BYTES } from './server-speech.js';

const ROOT = resolve(fileURLToPath(new URL('./public', import.meta.url)));
const PORT = Number(process.env.PORT ?? 3000); // PORT=0 picks a free port (used by the tests)
const HOST = process.env.HOST || '0.0.0.0';
const LLM_API_KEY = (process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '').trim();
const LLM_BASE_URL = (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
const LLM_MODEL = (process.env.LLM_MODEL || 'gpt-4o-mini').trim();
const VERSION = '0.2.0';
const RATE_LIMIT = Number(process.env.EXTRACT_RATE_LIMIT) || 30; // AI extractions per client per minute
// Server speech listens phrase by phrase (one request per phrase), so it has its own, larger budget.
const SPEECH_RATE_LIMIT = Number(process.env.SPEECH_RATE_LIMIT) || 120;

// A bad LLM_BASE_URL must not crash the server: AI stays off and the app uses its on-device parser.
let LLM_HOST = null;
try { LLM_HOST = new URL(LLM_BASE_URL).host; } catch { if (LLM_API_KEY) console.warn(`LLM_BASE_URL is not a valid URL (${LLM_BASE_URL}). AI extraction is off.`); }
const AI_ENABLED = Boolean(LLM_API_KEY && LLM_HOST);

// Clinic data (appointment queue + saved prescriptions) lives on this server, inside the clinic,
// so the nurse's intake reaches the doctor's screen on another device. Nothing goes to a cloud.
const DATA_DIR = resolve(process.env.DATA_DIR || fileURLToPath(new URL('./data', import.meta.url)));
const DATA_FILE = join(DATA_DIR, 'clinic.json');
// Optional PIN for the clinic data API. Strongly recommended when other devices on the network can reach this server.
const CLINIC_PIN = String(process.env.CLINIC_PIN || '').trim();
// Optional HTTPS: browsers only allow the microphone on other devices over HTTPS (localhost is exempt).
const TLS_CERT = process.env.TLS_CERT || '';
const TLS_KEY = process.env.TLS_KEY || '';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'microphone=(self)',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
};

const SYSTEM_PROMPT = `You turn an Indian outpatient doctor's spoken consultation summary into a structured record.
The speech may mix English with Hindi or Telugu, romanized (for example "do din se pet dard", "sugar levels ekkuva ga unnayi", "continue cheyyandi")
or in Devanagari / Telugu script (for example "मरीज़ का नाम सुनीता", "రమేష్ గారు యాభై ఎనిమిది సంవత్సరాలు"). Write names in English letters.
Return ONLY a JSON object with exactly these keys:
{
  "patient": {"name": string, "age": number|null, "sex": "Male"|"Female"|"Other"|""},
  "complaints": [{"symptom": string, "durationDays": number|null}],
  "findings": [string],
  "diagnosis": string,
  "medications": [{"drug": string, "strength": number|null, "unit": "mg"|"mcg"|"g"|"ml"|"IU"|"sachet"|"tablet"|"", "frequency": one of ${JSON.stringify([...FREQUENCIES, ''])}, "asNeeded": boolean, "durationDays": number|null, "ongoing": boolean, "instructions": string}],
  "advice": [string],
  "followUpDays": number|null,
  "missingOrUnclear": [string]
}
Rules:
- Write symptoms and findings as short English clinical terms (e.g. "pet dard" -> "Abdominal pain", "ulti" -> "Vomiting").
- Use generic drug names, capitalised (e.g. "Dolo" -> "Paracetamol", "Pan" -> "Pantoprazole").
- Shorthand: OD once daily, BD twice daily, TDS three times daily, QID four times daily, HS at bedtime, SOS as needed, AC before food, PC after food, 1-0-1 = twice daily.
- Self-corrections: "500, no, make it 650" means 650.
- "continue" means an ongoing medicine: ongoing=true and durationDays=null.
- Convert weeks to days (x7) and months to days (x30).
- NEVER invent values. If the doctor did not say a strength, unit, frequency or duration, use null or "".
- "missingOrUnclear" lists the fields that were not said or that you are unsure about, as paths such as
  "patient.name", "patient.age", "diagnosis", "followUpDays", "complaints.0.durationDays",
  "medications.0.strength", "medications.0.unit", "medications.0.frequency", "medications.0.durationDays" (0-based index).`;

const COMMAND_PROMPT = `You edit a structured outpatient record using a doctor's spoken voice command.
The command may mix English with Hindi or Telugu. You receive the current record as JSON and the command.
Return ONLY a JSON object: {"ops": [...], "reply": string}
- "ops" is a JSON Patch (RFC 6902 subset). Each op is {"op": "add"|"replace"|"remove", "path": string, "value": any}.
- Allowed paths: /patient/name, /patient/age, /patient/sex, /diagnosis, /followUpDays, /findings/-, /advice/-,
  /complaints/-, /complaints/<i>, /complaints/<i>/symptom, /complaints/<i>/durationDays,
  /medications/-, /medications/<i>, and /medications/<i>/<field> where field is one of
  drug, strength, unit, frequency, asNeeded, durationDays, ongoing, instructions. <i> is the 0-based index in the record you were given.
- A new medication (add to /medications/-) is an object with the same fields as the existing medications.
- frequency must be one of ${JSON.stringify(FREQUENCIES)}. Units: mg, mcg, g, ml, IU, sachet, tablet. Durations are in days (weeks x7, months x30).
- "reply" is a very short confirmation to read aloud, e.g. "Paracetamol set to 500 mg".
- Never confirm, save or discard the record: only edit fields. NEVER invent values the doctor did not say.
- If the command is not an edit you understand, return {"ops": [], "reply": ""}.`;

const httpError = (status, error, message) => Object.assign(new Error(message || error), { status, code: error });

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra });
  res.end(res.req?.method === 'HEAD' ? undefined : (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)));
}

const BODY_LIMIT = 64 * 1024;
function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolvePromise, reject) => {
    if (Number(req.headers['content-length']) > limit) { req.resume(); reject(httpError(413, 'too_large', 'Request too large')); return; }
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (c) => {
      if (tooLarge) return; // keep draining so the 413 response can be delivered
      size += c.length;
      if (size > limit) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => (tooLarge ? reject(httpError(413, 'too_large', 'Request too large')) : resolvePromise(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

// The AI proxy spends the clinic's API key, so only this app may call it:
// same-origin browsers only, JSON only (a cross-site form or text/plain post is refused), and rate limited.
function checkSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // same-origin fetches without Origin, curl, tests
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

const hits = new Map(); // client ip -> timestamps in the last minute (AI)
const speechHits = new Map(); // the same for server speech
function rateLimited(req, { map = hits, limit = RATE_LIMIT } = {}) {
  const ip = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const recent = (map.get(ip) || []).filter((t) => now - t < 60_000);
  recent.push(now);
  map.set(ip, recent);
  if (map.size > 5000) for (const [k, v] of map) if (!v.some((t) => now - t < 60_000)) map.delete(k);
  return recent.length > limit;
}

function extractJson(content) {
  const text = String(content || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('AI reply was not JSON');
  return JSON.parse(text.slice(start, end + 1));
}

// One call to any OpenAI-compatible chat API (OpenAI, Gemini's OpenAI endpoint, Groq, OpenRouter, a local server...).
// Tries JSON mode first, then retries once without it, but only when the provider rejected the
// request itself (HTTP 400: JSON mode unsupported) or replied with something that was not JSON.
// A wrong key (401/403), unknown model (404) or quota (429) fails at once instead of doubling the calls.
async function chatJson(system, user) {
  let lastError;
  for (const jsonMode of [true, false]) {
    try {
      const res = await fetch(`${LLM_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${LLM_API_KEY}` },
        body: JSON.stringify({
          model: LLM_MODEL,
          temperature: 0,
          ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) throw Object.assign(new Error(`AI provider returned HTTP ${res.status}`), { providerStatus: res.status });
      const data = await res.json();
      return extractJson(data?.choices?.[0]?.message?.content);
    } catch (err) {
      lastError = err;
      const retryable = err.providerStatus === 400 || err instanceof SyntaxError || /not JSON/.test(err.message);
      if (!retryable) break;
    }
  }
  throw lastError;
}

async function extractWithAI(transcript, today) {
  const record = sanitizeRecord(await chatJson(SYSTEM_PROMPT, `Today's date: ${today}\nTranscript:\n"""${transcript}"""`));
  record.acknowledged = []; // only the doctor confirms safety warnings, never the model
  return record;
}

// Voice edit: the model returns a JSON patch; only whitelisted, valid ops are passed back to the browser.
async function commandWithAI(command, record) {
  const reply = await chatJson(COMMAND_PROMPT, `Current record:\n${JSON.stringify(record)}\nVoice command:\n"""${command}"""`);
  const { applied } = applyRecordPatch(record, reply?.ops);
  return { ops: applied, reply: typeof reply?.reply === 'string' ? reply.reply.trim().slice(0, 200) : '' };
}

// ---------- clinic data store (one JSON file, written atomically) ----------
let db = { appointments: [], visits: [] };
let writing = Promise.resolve();

async function loadDb() {
  try {
    const data = JSON.parse(await readFile(DATA_FILE, 'utf8'));
    db = { appointments: Array.isArray(data.appointments) ? data.appointments : [], visits: Array.isArray(data.visits) ? data.visits : [] };
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`[data] could not read ${DATA_FILE}: ${err.message}. Starting empty; the old file is kept.`);
    if (err.code !== 'ENOENT') { try { await rename(DATA_FILE, `${DATA_FILE}.corrupt-${Date.now()}`); } catch { /* ignore */ } }
  }
}

function saveDb() {
  const snapshot = JSON.stringify(db);
  writing = writing.then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    const tmp = `${DATA_FILE}.${process.pid}.tmp`;
    await writeFile(tmp, snapshot);
    await rename(tmp, DATA_FILE);
  }).catch((err) => console.error(`[data] could not save: ${err.message}`));
  return writing;
}

const META = ['id', 'transcript', 'language', 'source', 'dictatedWith', 'status', 'createdAt', 'confirmedAt', 'confirmedBy', 'editedAt', 'appointmentId'];
function cleanVisit(raw, id) {
  const r = sanitizeRecord(raw);
  for (const k of META) if (raw[k] != null) r[k] = typeof raw[k] === 'number' ? raw[k] : String(raw[k]).slice(0, 20000);
  const tb = cleanTeachBack(raw.teachBack);
  if (tb) r.teachBack = tb;
  r.id = id;
  r.status = 'confirmed';
  r.confirmedAt = Number(raw.confirmedAt) || Date.now();
  return r;
}

const localDay = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };
// waiting -> with-doctor -> ready (prescription back at the nurse desk) -> completed (printed, handed over).
// 'done' is the older name for 'ready' and is still accepted.
const APPT_STATUSES = new Set(['waiting', 'with-doctor', 'ready', 'done', 'completed', 'cancelled']);

function newAppointment(raw) {
  const r = sanitizeRecord(raw);
  const now = Date.now();
  const token = db.appointments.filter((a) => localDay(a.createdAt) === localDay(now)).length + 1;
  return {
    id: randomUUID(),
    token,
    status: 'waiting',
    createdAt: now,
    takenBy: String(raw.takenBy || 'nurse').slice(0, 80),
    transcript: String(raw.transcript || '').slice(0, 20000),
    language: String(raw.language || '').slice(0, 10),
    patient: r.patient,
    complaints: r.complaints,
    findings: r.findings,
    notes: r.notes,
  };
}

function pinOk(req) {
  if (!CLINIC_PIN) return true;
  const given = createHash('sha256').update(String(req.headers['x-clinic-pin'] || '')).digest();
  return timingSafeEqual(given, createHash('sha256').update(CLINIC_PIN).digest());
}

// PIN guessing limit: after PIN_FAIL_LIMIT wrong PINs from one address within PIN_FAIL_WINDOW, every clinic
// request from that address gets a 429 until the oldest failure is older than the window (a correct PIN does not
// get through either, otherwise guessing could simply continue). Other addresses are not affected.
// A missing/empty PIN is not a guess (the app asks for the PIN that way), so it is not counted.
const PIN_FAIL_LIMIT = 10;
const PIN_FAIL_WINDOW = 10 * 60_000;
const pinFails = new Map(); // client ip -> timestamps of wrong PINs within the window
const clientIp = (req) => req.socket.remoteAddress || 'unknown';
function pinRetryAfter(req) {
  const now = Date.now();
  const recent = (pinFails.get(clientIp(req)) || []).filter((t) => now - t < PIN_FAIL_WINDOW);
  if (recent.length < PIN_FAIL_LIMIT) return 0;
  return Math.max(1, Math.ceil((recent[recent.length - PIN_FAIL_LIMIT] + PIN_FAIL_WINDOW - now) / 1000));
}
function notePinFailure(req) {
  if (!String(req.headers['x-clinic-pin'] || '')) return;
  const ip = clientIp(req);
  const now = Date.now();
  const recent = (pinFails.get(ip) || []).filter((t) => now - t < PIN_FAIL_WINDOW);
  recent.push(now);
  pinFails.set(ip, recent.slice(-PIN_FAIL_LIMIT));
  if (pinFails.size > 5000) for (const [k, v] of pinFails) if (!v.some((t) => now - t < PIN_FAIL_WINDOW)) pinFails.delete(k);
}

// Returns true when the request was handled.
async function handleClinicApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', 'appointments', ':id']
  const kind = parts[1];
  if (!['clinic', 'appointments', 'visits', 'import'].includes(kind)) return false;
  if (!checkSameOrigin(req)) { send(res, 403, { error: 'forbidden_origin' }); return true; }
  if (CLINIC_PIN) {
    const wait = pinRetryAfter(req);
    if (wait) {
      send(res, 429, { error: 'pin_locked', message: `Too many wrong PIN attempts. Try again in ${Math.ceil(wait / 60)} minute(s).` }, undefined, { 'Retry-After': String(wait) });
      return true;
    }
    if (!pinOk(req)) {
      notePinFailure(req);
      send(res, 401, { error: 'pin_required', message: 'Enter the clinic PIN.' });
      return true;
    }
  }
  const write = req.method !== 'GET';
  if (write && !/^application\/json\b/i.test(req.headers['content-type'] || '')) { send(res, 415, { error: 'json_required' }); return true; }
  const body = async (limit) => {
    const raw = await readBody(req, limit);
    try { const v = JSON.parse(raw || '{}'); if (v && typeof v === 'object') return v; } catch { /* fall through */ }
    throw httpError(400, 'bad_json');
  };
  const id = parts[2];

  if (kind === 'clinic' && req.method === 'GET') {
    // Open appointments plus the last 3 days, and saved prescriptions (newest 5000).
    const since = Date.now() - 3 * 86400000;
    send(res, 200, {
      serverTime: Date.now(),
      appointments: db.appointments.filter((a) => a.createdAt >= since || a.status === 'waiting' || a.status === 'with-doctor'),
      visits: db.visits.slice(-5000),
    });
    return true;
  }
  if (kind === 'appointments' && req.method === 'POST' && !id) {
    const appt = newAppointment(await body());
    if (!appt.patient.name) { send(res, 400, { error: 'name_required', message: 'Patient name is required.' }); return true; }
    db.appointments.push(appt);
    await saveDb();
    send(res, 201, appt);
    return true;
  }
  if (kind === 'appointments' && req.method === 'PATCH' && id) {
    const appt = db.appointments.find((a) => a.id === id);
    if (!appt) { send(res, 404, { error: 'not_found' }); return true; }
    const b = await body();
    if (b.status != null) {
      if (!APPT_STATUSES.has(b.status)) { send(res, 400, { error: 'bad_status' }); return true; }
      appt.status = b.status;
      if (b.status === 'with-doctor' && !appt.calledAt) appt.calledAt = Date.now();
      if (b.status === 'ready' || b.status === 'done') appt.doneAt = Date.now();
      if (b.status === 'completed') appt.completedAt = Date.now();
      if (b.status === 'waiting') { delete appt.calledAt; }
    }
    if (b.visitId != null) appt.visitId = String(b.visitId).slice(0, 80);
    if (b.printed) appt.printedAt = Date.now();
    if (b.recall && appt.status === 'with-doctor') appt.recalledAt = Date.now(); // "Call again": the waiting room hears it once more
    await saveDb();
    send(res, 200, appt);
    return true;
  }
  if (kind === 'visits' && req.method === 'PUT' && id) {
    const raw = await body();
    const visit = cleanVisit(raw, id.slice(0, 80));
    // Same safety gate as the Save button: a prescription with no medicines, or a medicine without its
    // strength, unit, frequency or duration, is never stored as confirmed, whoever sends it.
    // (Nurse intakes go to /api/appointments and drafts stay in the browser, so neither is checked here.)
    const ack = Array.isArray(raw.acknowledged) ? raw.acknowledged.map(String) : [];
    const check = validateRecord({ ...visit, acknowledged: visit.acknowledged ?? ack });
    if (!check.ok) {
      send(res, 422, { error: 'unsafe_record', message: check.blocking[0].message, blocking: check.blocking.map((b) => b.message) });
      return true;
    }
    const at = db.visits.findIndex((v) => v.id === visit.id);
    if (at >= 0) db.visits[at] = visit; else db.visits.push(visit);
    await saveDb();
    send(res, 200, visit);
    return true;
  }
  if (kind === 'visits' && req.method === 'DELETE' && !id) {
    db = { appointments: [], visits: [] };
    await saveDb();
    send(res, 200, { ok: true });
    return true;
  }
  if (kind === 'import' && req.method === 'POST') {
    // One-time move of visits saved in a browser (earlier versions) into the clinic store.
    const b = await body(5 * 1024 * 1024);
    let added = 0;
    let skipped = 0;
    for (const v of Array.isArray(b.visits) ? b.visits : []) {
      if (!v || typeof v !== 'object' || !v.id || db.visits.some((x) => x.id === String(v.id))) continue;
      const visit = cleanVisit(v, String(v.id).slice(0, 80));
      // Same Save gate as PUT /api/visits: an incomplete prescription is never stored as confirmed.
      if (!validateRecord({ ...visit, acknowledged: visit.acknowledged ?? (Array.isArray(v.acknowledged) ? v.acknowledged.map(String) : []) }).ok) { skipped++; continue; }
      db.visits.push(visit);
      added++;
    }
    if (added) await saveDb();
    send(res, 200, { added, skipped });
    return true;
  }
  send(res, 405, { error: 'method_not_allowed' });
  return true;
}

async function serveStatic(pathname, res) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, 'Bad request', 'text/plain; charset=utf-8'); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = resolve(ROOT, `.${rel}`);
  if (file !== ROOT && !file.startsWith(ROOT + sep)) return send(res, 403, 'Forbidden', 'text/plain; charset=utf-8');
  try {
    const body = await readFile(file);
    send(res, 200, body, MIME[extname(file).toLowerCase()] || 'application/octet-stream', { 'Cache-Control': 'no-cache' });
  } catch {
    send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  }
}

const handler = async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, 'ok', 'text/plain; charset=utf-8');

    if (req.method === 'GET' && url.pathname === '/api/config') {
      return send(res, 200, {
        version: VERSION,
        llmEnabled: AI_ENABLED,
        model: AI_ENABLED ? LLM_MODEL : null,
        provider: AI_ENABLED ? LLM_HOST : null,
        message: AI_ENABLED ? `AI extraction on (${LLM_MODEL})` : 'AI key not set: using the on-device parser',
        clinicStore: true,
        pinRequired: Boolean(CLINIC_PIN),
        // Server speech: 'wispr-flow' (Flow API key set), 'sarvam' (Sarvam key set), 'open-model' (ASR_URL set) or null (off).
        serverSpeech: speechProvider(),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/transcribe') {
      if (!checkSameOrigin(req)) return send(res, 403, { error: 'forbidden_origin', message: 'Only the ClinVox app may call this endpoint.' });
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'json_required', message: 'Send Content-Type: application/json.' });
      if (!speechProvider()) return send(res, 501, { error: 'speech_not_configured', message: 'Server speech is off: use Chrome or Wispr Flow dictation.' });
      if (!pinOk(req)) return send(res, 401, { error: 'pin_required', message: 'Enter the clinic PIN.' });
      if (rateLimited(req, { map: speechHits, limit: SPEECH_RATE_LIMIT })) return send(res, 429, { error: 'rate_limited', message: 'Too many requests.' }, undefined, { 'Retry-After': '60' });
      const raw = await readBody(req, Math.ceil(MAX_AUDIO_BYTES * 4 / 3) + 4096);
      let payload;
      try { payload = JSON.parse(raw || '{}'); } catch { return send(res, 400, { error: 'bad_json' }); }
      try {
        return send(res, 200, await transcribe({ audio: payload?.audio, lang: payload?.lang }));
      } catch (err) {
        return send(res, err.status || 502, { error: err.code || 'speech_failed', message: err.message });
      }
    }

    if (url.pathname.startsWith('/api/') && (await handleClinicApi(req, res, url))) return undefined;

    if (req.method === 'POST' && url.pathname === '/api/extract') {
      if (!checkSameOrigin(req)) return send(res, 403, { error: 'forbidden_origin', message: 'Only the ClinVox app may call this endpoint.' });
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'json_required', message: 'Send Content-Type: application/json.' });
      if (!AI_ENABLED) return send(res, 501, { error: 'key_not_set', message: 'AI key not set. The app uses its on-device parser instead.' });
      if (rateLimited(req)) return send(res, 429, { error: 'rate_limited', message: 'Too many requests. The app uses its on-device parser meanwhile.' }, undefined, { 'Retry-After': '60' });
      const raw = await readBody(req); // a 413 is thrown to the handler below
      let payload;
      try { payload = JSON.parse(raw || '{}'); } catch { return send(res, 400, { error: 'bad_json' }); }
      if (!payload || typeof payload !== 'object') return send(res, 400, { error: 'bad_json' });
      const transcript = typeof payload.transcript === 'string' ? payload.transcript.trim() : '';
      if (!transcript || transcript.length > 5000) return send(res, 400, { error: 'transcript_required', message: 'Send a transcript of 1 to 5000 characters.' });
      const today = /^\d{4}-\d{2}-\d{2}$/.test(payload.today || '') ? payload.today : new Date().toISOString().slice(0, 10);
      try {
        const record = await extractWithAI(transcript, today);
        return send(res, 200, { source: 'ai', model: LLM_MODEL, record });
      } catch (err) {
        console.error(`[extract] AI unavailable: ${err.message}`); // never log the transcript
        return send(res, 502, { error: 'ai_unavailable', message: 'The AI provider did not answer. The app uses its on-device parser instead.' });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/command') {
      if (!checkSameOrigin(req)) return send(res, 403, { error: 'forbidden_origin', message: 'Only the ClinVox app may call this endpoint.' });
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'json_required', message: 'Send Content-Type: application/json.' });
      if (!AI_ENABLED) return send(res, 501, { error: 'key_not_set', message: 'AI key not set. Voice commands use the on-device parser.' });
      if (rateLimited(req)) return send(res, 429, { error: 'rate_limited', message: 'Too many requests. Voice commands use the on-device parser meanwhile.' }, undefined, { 'Retry-After': '60' });
      let payload;
      try { payload = JSON.parse((await readBody(req)) || '{}'); } catch { return send(res, 400, { error: 'bad_json' }); }
      if (!payload || typeof payload !== 'object') return send(res, 400, { error: 'bad_json' });
      const command = typeof payload.command === 'string' ? payload.command.trim() : '';
      if (!command || command.length > 500) return send(res, 400, { error: 'command_required', message: 'Send a command of 1 to 500 characters.' });
      try {
        const result = await commandWithAI(command, sanitizeRecord(payload.record));
        return send(res, 200, { source: 'ai', model: LLM_MODEL, ...result });
      } catch (err) {
        console.error(`[command] AI unavailable: ${err.message}`); // never log the command or record
        return send(res, 502, { error: 'ai_unavailable', message: 'The AI provider did not answer. Voice commands use the on-device parser.' });
      }
    }

    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(url.pathname, res);
    return send(res, 405, { error: 'method_not_allowed' });
  } catch (err) {
    if (err.status) return send(res, err.status, { error: err.code || 'error', message: err.message });
    console.error(`[server] ${err.stack || err.message}`);
    return send(res, 500, { error: 'server_error', message: 'Something went wrong on the server.' });
  }
};

const server = TLS_CERT && TLS_KEY
  ? https.createServer({ cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) }, handler)
  : http.createServer(handler);
await loadDb();

server.listen(PORT, HOST, () => {
  console.log(`ClinVox ${VERSION} running at ${TLS_CERT && TLS_KEY ? 'https' : 'http'}://localhost:${server.address().port}`);
  console.log(`Clinic data: ${DATA_FILE}${CLINIC_PIN ? ' (PIN protected)' : ' (no PIN set: set CLINIC_PIN if other devices can reach this server)'}`);
  console.log(AI_ENABLED ? `AI extraction: on (${LLM_MODEL} via ${LLM_HOST})` : 'AI extraction: key not set, using the on-device parser (this is fine).');
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
