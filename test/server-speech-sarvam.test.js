// Sarvam speech-to-text (server-speech.js): the REST request, long dictations cut into pieces under
// 30 seconds at pauses, and errors. Tried against a local stand-in that reads the multipart form.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { speechProvider, transcribe, parseWav, wavFile, splitAtPauses, SARVAM_MAX_SECONDS } from '../server-speech.js';

const RATE = 16000;

/** 16-bit mono PCM: a 300 Hz tone, silent wherever quiet(t) is true. */
function pcm(seconds, quiet = () => false) {
  const n = Math.round(seconds * RATE);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(quiet(i / RATE) ? 0 : Math.round(8000 * Math.sin((2 * Math.PI * 300 * i) / RATE)), i * 2);
  return b;
}
const wavBase64 = (seconds, quiet) => wavFile(pcm(seconds, quiet), RATE).toString('base64');

function sarvamStandIn(handler) {
  return new Promise((resolve) => {
    const seen = [];
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const text = body.toString('latin1');
        const field = (name) => (text.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`)) || [])[1] ?? null;
        const at = body.indexOf('RIFF');
        const call = {
          headers: req.headers,
          language: field('language_code'),
          model: field('model'),
          mode: field('mode'),
          filename: (text.match(/name="file"; filename="([^"]+)"/) || [])[1] ?? null,
          seconds: at >= 0 ? body.readUInt32LE(at + 40) / (RATE * 2) : null,
        };
        seen.push(call);
        const [status, json] = handler(call);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, seen, url: `http://127.0.0.1:${srv.address().port}` }));
  });
}

test('Sarvam is used when its key is set; the Wispr Flow API still wins if both are', () => {
  assert.equal(speechProvider({ SARVAM_API_KEY: 'k' }), 'sarvam');
  assert.equal(speechProvider({ SARVAM_API_KEY: 'k', ASR_URL: 'http://x' }), 'sarvam');
  assert.equal(speechProvider({ SARVAM_API_KEY: 'k', WISPR_FLOW_API_KEY: 'w' }), 'wispr-flow');
  assert.equal(speechProvider({ SARVAM_API_KEY: '' }), null);
});

test('a short dictation goes to Sarvam in one request, with the key, the language and a WAV file', async () => {
  const { srv, seen, url } = await sarvamStandIn(() => [200, { transcript: ' Paracetamol 650 roju moodu saarlu ', language_code: 'te-IN' }]);
  try {
    const out = await transcribe({ audio: wavBase64(10), lang: 'te-IN' }, { SARVAM_API_KEY: 'secret', SARVAM_API_URL: url });
    assert.equal(out.provider, 'sarvam');
    assert.equal(out.text, 'Paracetamol 650 roju moodu saarlu');
    assert.equal(out.pieces, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers['api-subscription-key'], 'secret');
    assert.match(seen[0].headers['content-type'], /^multipart\/form-data; boundary=/);
    assert.equal(seen[0].language, 'te-IN');
    assert.equal(seen[0].filename, 'clinvox.wav');
    assert.equal(seen[0].model, null, "Sarvam's default model unless SARVAM_MODEL is set");
    assert.ok(Math.abs(seen[0].seconds - 10) < 0.001);
  } finally {
    srv.close();
  }
});

test('the dictation language picks Sarvam\'s language code; SARVAM_MODEL, SARVAM_MODE and SARVAM_LANGUAGE are passed on', async () => {
  const { srv, seen, url } = await sarvamStandIn(() => [200, { transcript: 'ok' }]);
  try {
    await transcribe({ audio: wavBase64(2), lang: 'hi-IN' }, { SARVAM_API_KEY: 'k', SARVAM_API_URL: url });
    await transcribe({ audio: wavBase64(2), lang: 'en-IN' }, { SARVAM_API_KEY: 'k', SARVAM_API_URL: url });
    await transcribe({ audio: wavBase64(2), lang: 'te-IN' }, { SARVAM_API_KEY: 'k', SARVAM_API_URL: url, SARVAM_MODEL: 'saaras:v3', SARVAM_MODE: 'codemix', SARVAM_LANGUAGE: 'unknown' });
    assert.deepEqual(seen.map((c) => c.language), ['hi-IN', 'en-IN', 'unknown']);
    assert.equal(seen[2].model, 'saaras:v3');
    assert.equal(seen[2].mode, 'codemix');
  } finally {
    srv.close();
  }
});

test('a long dictation goes in pieces under 30 seconds, and the text comes back in the spoken order', async () => {
  const { srv, seen, url } = await sarvamStandIn((call) => [200, { transcript: `[${call.seconds.toFixed(3)}]` }]);
  try {
    const expected = splitAtPauses(pcm(65), RATE).map((p) => `[${(p.length / (RATE * 2)).toFixed(3)}]`).join(' ');
    const out = await transcribe({ audio: wavBase64(65), lang: 'te-IN' }, { SARVAM_API_KEY: 'k', SARVAM_API_URL: url });
    assert.equal(seen.length, 3);
    assert.equal(out.pieces, 3);
    for (const c of seen) assert.ok(c.seconds <= SARVAM_MAX_SECONDS, `piece of ${c.seconds} s`);
    assert.ok(Math.abs(seen.reduce((sum, c) => sum + c.seconds, 0) - 65) < 0.001, 'no audio lost or repeated');
    assert.equal(out.text, expected);
  } finally {
    srv.close();
  }
});

test('the cut lands in a pause, not in the middle of a word', () => {
  const pieces = splitAtPauses(pcm(40, (t) => t >= 26.2 && t < 26.8), RATE);
  const first = pieces[0].length / (RATE * 2);
  assert.ok(first > 26.2 && first < 26.8, `cut at ${first} s`);
  assert.equal(pieces.length, 2);
  assert.equal(pieces[0].length + pieces[1].length, pcm(40).length);
});

test('a WAV file is read back the way it was written; anything else is sent as it is', async () => {
  const samples = pcm(1.5);
  const back = parseWav(wavFile(samples, RATE));
  assert.equal(back.sampleRate, RATE);
  assert.ok(back.pcm.equals(samples));
  assert.equal(parseWav(Buffer.from('not a wav file at all, just text')), null);

  const { srv, seen, url } = await sarvamStandIn(() => [200, { transcript: 'from a webm' }]);
  try {
    const out = await transcribe({ audio: Buffer.from('GkXfo webm bytes').toString('base64'), lang: 'en-IN' }, { SARVAM_API_KEY: 'k', SARVAM_API_URL: url });
    assert.equal(out.text, 'from a webm');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].seconds, null);
  } finally {
    srv.close();
  }
});

test('a refused key, rate limiting and an unreachable Sarvam each give a clear error', async () => {
  const { srv, url } = await sarvamStandIn(() => [403, { error: { code: 'invalid_api_key_error' } }]);
  try {
    await assert.rejects(transcribe({ audio: wavBase64(3), lang: 'en-IN' }, { SARVAM_API_KEY: 'bad', SARVAM_API_URL: url }),
      (e) => e.status === 502 && e.code === 'speech_failed' && /API key/.test(e.message));
  } finally {
    srv.close();
  }
  const busy = await sarvamStandIn(() => [429, { error: 'rate limited' }]);
  try {
    await assert.rejects(transcribe({ audio: wavBase64(3), lang: 'en-IN' }, { SARVAM_API_KEY: 'k', SARVAM_API_URL: busy.url }),
      (e) => e.code === 'speech_failed' && /limiting/.test(e.message));
  } finally {
    busy.srv.close();
  }
  await assert.rejects(transcribe({ audio: wavBase64(3), lang: 'en-IN' }, { SARVAM_API_KEY: 'k', SARVAM_API_URL: 'http://127.0.0.1:9' }),
    (e) => e.status === 502 && e.code === 'speech_unreachable');
});
