// Server tests: start the real server.js on a free port, with a fake OpenAI-compatible provider.
// Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const who = (p) => ({ name: p.name, age: p.age, sex: p.sex });
const SERVER = fileURLToPath(new URL('../server.js', import.meta.url));
const children = [];
const tmpDirs = [];
after(() => { children.forEach((c) => c.kill()); tmpDirs.forEach((d) => rmSync(d, { recursive: true, force: true })); });
const newDataDir = () => { const d = mkdtempSync(join(tmpdir(), 'clinvox-test-')); tmpDirs.push(d); return d; };

function startServer(env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      env: { PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1', LLM_API_KEY: '', DATA_DIR: newDataDir(), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/localhost:(\d+)/);
      if (m) resolve(`http://127.0.0.1:${m[1]}`);
    });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${out}`)));
  });
}

// Fake provider: replies with `handler(body, callNo)` -> { status, json }.
function fakeProvider(handler) {
  return new Promise((resolve) => {
    const calls = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        calls.push({ auth: req.headers.authorization, body: parsed });
        const { status, json } = handler(parsed, calls.length);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      children.push({ kill: () => srv.close() });
      resolve({ url: `http://127.0.0.1:${srv.address().port}/v1`, calls });
    });
  });
}

const aiReply = (record) => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify(record) } }] } });
const post = (base, body, headers = {}) => fetch(`${base}/api/extract`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
});
// Raw request so the path reaches the server exactly as written (fetch would normalise "..").
const rawGet = (base, path) => new Promise((resolve, reject) => {
  const u = new URL(base);
  http.get({ host: u.hostname, port: u.port, path }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
});

test('server without an AI key: health, config, static files, safe paths', async () => {
  const base = await startServer();
  assert.equal(await (await fetch(`${base}/healthz`)).text(), 'ok');
  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(cfg.llmEnabled, false);
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(`${base}/js/translit.js`)).status, 200);
  assert.equal(await rawGet(base, '/..%2fserver.js'), 403, 'path traversal is blocked');
  assert.notEqual(await rawGet(base, '/%2e%2e/server.js'), 200, 'server source is never served');
  assert.equal(await rawGet(base, '/%E0%A4%A'), 400, 'malformed URL is a 400, not a 500');
  assert.equal((await post(base, { transcript: 'Patient Ravi' })).status, 501);
  assert.equal((await fetch(`${base}/`, { method: 'DELETE' })).status, 405);
});

test('AI extraction: success, record sanitised, transcript sent, key used', async () => {
  const provider = await fakeProvider(() => aiReply({ patient: { name: 'Ravi', age: '35', sex: 'm' }, medications: [{ drug: 'Paracetamol', strength: '650', frequency: 'three times daily', durationDays: 3 }] }));
  const base = await startServer({ LLM_API_KEY: 'test-key', LLM_BASE_URL: provider.url });
  assert.equal((await (await fetch(`${base}/api/config`)).json()).llmEnabled, true);
  const res = await post(base, { transcript: 'Patient Ravi 35 male paracetamol 650 tds 3 days', today: '2026-11-29' });
  assert.equal(res.status, 200);
  const { record } = await res.json();
  assert.deepEqual(who(record.patient), { name: 'Ravi', age: 35, sex: 'Male' });
  assert.equal(record.medications[0].strength, 650);
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0].auth, 'Bearer test-key');
  assert.match(provider.calls[0].body.messages[1].content, /paracetamol 650 tds/);
});

test('AI proxy is locked to this app: origin, content type, size, rate limit', async () => {
  const provider = await fakeProvider(() => aiReply({ patient: { name: 'A' } }));
  const base = await startServer({ LLM_API_KEY: 'k', LLM_BASE_URL: provider.url, EXTRACT_RATE_LIMIT: '6' });
  assert.equal((await post(base, { transcript: 'x' }, { Origin: 'https://evil.example' })).status, 403, 'other websites are refused');
  const plain = await fetch(`${base}/api/extract`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"transcript":"x"}' });
  assert.equal(plain.status, 415, 'cross-site "simple" text/plain posts are refused');
  const big = await post(base, { transcript: 'a'.repeat(70 * 1024) });
  assert.equal(big.status, 413, 'oversized body gets a 413 response');
  assert.equal((await post(base, '{not json')).status, 400);
  assert.equal((await post(base, { transcript: '' })).status, 400);
  assert.equal(provider.calls.length, 0, 'none of the refused requests reached the provider');
  // The 3 invalid requests above (413, 400, 400) count towards the limit of 6 per minute too.
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await post(base, { transcript: 'Patient A' }, { Origin: base })).status);
  assert.deepEqual(statuses, [200, 200, 200, 429], 'rate limited after 6 requests a minute');
});

test('server speech has its own rate budget, apart from AI extraction', async () => {
  const provider = await fakeProvider(() => aiReply({ patient: { name: 'A' } }));
  const asr = await fakeProvider(() => ({ status: 200, json: { text: 'paracetamol 650' } }));
  const base = await startServer({ LLM_API_KEY: 'k', LLM_BASE_URL: provider.url, EXTRACT_RATE_LIMIT: '2', ASR_URL: asr.url, SPEECH_RATE_LIMIT: '4' });
  const speak = () => fetch(`${base}/api/transcribe`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ audio: 'UklGRg==', lang: 'en-IN' }) }).then((r) => r.status);
  const statuses = [];
  for (let i = 0; i < 3; i++) statuses.push(await speak());
  // Listening sends a request per phrase: those do not use up the AI budget...
  for (let i = 0; i < 2; i++) statuses.push((await post(base, { transcript: 'Patient A' }, { Origin: base })).status);
  // ...and the AI calls do not use up the speech budget.
  statuses.push(await speak(), await speak());
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 429], 'speech: 4 a minute here, AI: 2, counted apart');
  assert.equal(asr.calls.length, 4);
});

test('AI failures: no retry on a wrong key, one retry when JSON mode is unsupported', async () => {
  const denied = await fakeProvider(() => ({ status: 401, json: { error: 'bad key' } }));
  const base1 = await startServer({ LLM_API_KEY: 'wrong', LLM_BASE_URL: denied.url });
  const r1 = await post(base1, { transcript: 'Patient A' });
  assert.equal(r1.status, 502);
  assert.doesNotMatch((await r1.json()).message, /401|HTTP/, 'provider details are not leaked to the browser');
  assert.equal(denied.calls.length, 1, 'a wrong key is not retried');

  const noJsonMode = await fakeProvider((body) => (body.response_format ? { status: 400, json: { error: 'json mode unsupported' } } : aiReply({ patient: { name: 'B' } })));
  const base2 = await startServer({ LLM_API_KEY: 'k', LLM_BASE_URL: noJsonMode.url });
  const r2 = await post(base2, { transcript: 'Patient B' });
  assert.equal(r2.status, 200);
  assert.equal(noJsonMode.calls.length, 2);
});

test('an invalid LLM_BASE_URL does not crash the server', async () => {
  const base = await startServer({ LLM_API_KEY: 'k', LLM_BASE_URL: 'not a url' });
  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(cfg.llmEnabled, false);
});

// ---------- clinic data: nurse intake -> queue -> doctor -> saved prescription ----------
const api = (base, path, method = 'GET', body, headers = {}) => fetch(`${base}${path}`, {
  method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}),
});

test('clinic store: intake creates a token in the queue, doctor saves, data survives a restart', async () => {
  const dir = newDataDir();
  const base = await startServer({ DATA_DIR: dir });
  const a1 = await (await api(base, '/api/appointments', 'POST', { patient: { name: 'Ravi', age: 35, sex: 'Male', phone: '+91 98765 43210' }, complaints: [{ symptom: 'Fever', durationDays: 2 }], findings: ['BP 130/80 mmHg'] })).json();
  const a2 = await (await api(base, '/api/appointments', 'POST', { patient: { name: 'Sunita' } })).json();
  assert.equal(a1.token, 1);
  assert.equal(a2.token, 2);
  assert.equal(a1.status, 'waiting');
  assert.equal(a1.patient.phone, '9876543210');
  assert.equal((await api(base, '/api/appointments', 'POST', { patient: { name: '' } })).status, 400, 'name is required');

  assert.equal((await api(base, `/api/appointments/${a1.id}`, 'PATCH', { status: 'with-doctor' })).status, 200);
  const visit = { id: 'v1', appointmentId: a1.id, patient: a1.patient, medications: [{ drug: 'Paracetamol', strength: 650, unit: 'mg', frequency: 'three times daily', durationDays: 3 }], confirmedAt: Date.now(), notes: 'Recheck BP' };
  assert.equal((await api(base, '/api/visits/v1', 'PUT', visit)).status, 200);
  assert.equal((await api(base, `/api/appointments/${a1.id}`, 'PATCH', { status: 'done', visitId: 'v1' })).status, 200);
  assert.equal((await api(base, `/api/appointments/${a1.id}`, 'PATCH', { status: 'bogus' })).status, 400);

  children.at(-1).kill();
  const again = await startServer({ DATA_DIR: dir });
  const data = await (await api(again, '/api/clinic')).json();
  assert.deepEqual(data.appointments.map((a) => [a.token, a.status]), [[1, 'done'], [2, 'waiting']]);
  assert.equal(data.visits.length, 1);
  assert.equal(data.visits[0].notes, 'Recheck BP');
  assert.equal(data.visits[0].appointmentId, a1.id);
});

test('clinic store: PIN, same-origin and JSON are enforced; import is de-duplicated', async () => {
  const base = await startServer({ CLINIC_PIN: '4321' });
  assert.equal((await (await fetch(`${base}/api/config`)).json()).pinRequired, true);
  assert.equal((await api(base, '/api/clinic')).status, 401);
  assert.equal((await api(base, '/api/clinic', 'GET', null, { 'X-Clinic-Pin': '0000' })).status, 401);
  const pin = { 'X-Clinic-Pin': '4321' };
  assert.equal((await api(base, '/api/clinic', 'GET', null, pin)).status, 200);
  assert.equal((await api(base, '/api/clinic', 'GET', null, { ...pin, Origin: 'https://evil.example' })).status, 403);
  const plain = await fetch(`${base}/api/visits/x`, { method: 'PUT', headers: { ...pin, 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(plain.status, 415);
  const med = { drug: 'Paracetamol', strength: 650, unit: 'mg', frequency: 'twice daily', durationDays: 5 };
  const visits = [{ id: 'a', patient: { name: 'A' }, medications: [med] }, { id: 'b', patient: { name: 'B' }, medications: [med] },
    { id: 'c', patient: { name: 'C' }, medications: [{ drug: 'Paracetamol' }] }]; // incomplete: same Save gate as PUT
  const first = await (await api(base, '/api/import', 'POST', { visits }, pin)).json();
  assert.equal(first.added, 2);
  assert.equal(first.skipped, 1);
  assert.equal((await (await api(base, '/api/import', 'POST', { visits }, pin)).json()).added, 0);
});

test('waiting room: "call again" marks a called patient, and the board and talking-prescription pages are served', async () => {
  const base = await startServer();
  const a = await (await api(base, '/api/appointments', 'POST', { patient: { name: 'Ravi' }, language: 'hi-IN' })).json();
  assert.equal(a.language, 'hi-IN');
  let r = await (await api(base, `/api/appointments/${a.id}`, 'PATCH', { recall: true })).json();
  assert.equal(r.recalledAt, undefined, 'a patient still waiting is not called again');
  await api(base, `/api/appointments/${a.id}`, 'PATCH', { status: 'with-doctor' });
  r = await (await api(base, `/api/appointments/${a.id}`, 'PATCH', { recall: true })).json();
  assert.ok(r.recalledAt > 0);
  for (const path of ['/listen.html', '/js/listen.js', '/js/announce.js', '/js/patient-voice.js', '/js/qr.js', '/css/listen.css']) {
    assert.equal((await fetch(`${base}${path}`)).status, 200, path);
  }
});
