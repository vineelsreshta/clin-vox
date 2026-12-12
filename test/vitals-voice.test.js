// Vitals by voice, as Chrome writes them: a BP reading said many ways must not be dropped or cut ("BP 1:30 by 80"
// is 130/80, not missing), and a vital already on the form can be corrected or removed by voice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTranscript, parseCommand, mergeRecords } from '../public/js/parser.js';

const vitals = (s) => parseTranscript(`Ravi 35 male ${s}`, { intake: true }).findings;
const intake = { kind: 'intake', patient: { name: 'Ravi', age: 35, sex: 'Male' }, complaints: [], findings: ['BP 30/80 mmHg', 'Pulse 92/min'], medications: [], advice: [], notes: '' };
const consult = { ...intake, kind: 'consult' };
// What the review screen does with a command that is not a fixed one: read it like dictation and merge.
const edit = (rec, said) => mergeRecords(rec, { ...parseTranscript(said, { expectName: false, intake: true }), medications: [] }).findings;

test('BP said many ways is 130/80, never dropped', () => {
  for (const s of ['BP 130 by 80', 'BP 1:30 by 80', 'BP 1 30 by 80', 'BP one thirty by eighty', 'BP one three zero by eight zero',
    'BP: 130/80', 'BP-130/80', 'BP 130-80', 'BP 130 80', 'BP 130 upon 80', 'BP 130 on 80', 'BP 130 slash 80', 'BP 130 x 80', 'BP 130 over 80',
    'B P 130 by 80', 'b.p. 130 by 80', 'bipi 130 by 80', 'blood pressure is 130 by 80', 'BP a hundred thirty by eighty',
    'बीपी 130 बाय 80', 'बीपी एक सौ तीस बाय अस्सी', 'बीपी 130 बटा 80', 'బీపీ 130 బై 80', 'బీపీ నూట ముప్పై బై ఎనభై']) {
    assert.deepEqual(vitals(`${s} pulse 92`), ['BP 130/80 mmHg', 'Pulse 92/min'], s);
  }
  assert.deepEqual(vitals('BP one ten by seventy'), ['BP 110/70 mmHg']); // was 11/70
  assert.deepEqual(vitals('BP 1:40 by 90'), ['BP 140/90 mmHg']);
  assert.deepEqual(vitals('BP 150 10 days back was high'), []); // "10 days" is not the lower number
});

test('Other vitals as people say them: pulse rate, per minute, degree, percent, kilo, RR, height', () => {
  assert.deepEqual(vitals('BP 130 by 80 pulse rate 92 per minute temperature 101 degree saturation 98 percent weight 68 kilo'),
    ['BP 130/80 mmHg', 'Temperature 101°F', 'SpO2 98%', 'Pulse 92/min', 'Weight 68 kg']);
  assert.deepEqual(vitals('respiratory rate 20 height 170 cm'), ['RR 20/min', 'Height 170 cm']);
  assert.deepEqual(vitals('BP 130 by 80, pulse 92, temp 98.6, spo2 98%, weight 68 kgs'),
    ['BP 130/80 mmHg', 'Pulse 92/min', 'Temperature 98.6°F', 'SpO2 98%', 'Weight 68 kg']);
});

test('Correcting a vital already on the form replaces it', () => {
  for (const s of ['BP 130 by 80', 'change BP to 130 by 80', 'BP should be 130 by 80', 'update BP 130 by 80', 'correct BP 130 by 80',
    'no BP is 130 by 80', 'BP 1:30 by 80', 'ClinVox BP 130 by 80', 'BP one thirty by eighty']) {
    assert.equal(parseCommand(s, intake).type, 'unknown', s); // the app then reads it like dictation
    assert.deepEqual(edit(intake, s), ['BP 130/80 mmHg', 'Pulse 92/min'], s);
  }
  for (const s of ['pulse 88', 'change pulse to 88', 'pulse is 88']) assert.deepEqual(edit(intake, s), ['BP 30/80 mmHg', 'Pulse 88/min'], s);
  assert.deepEqual(edit(intake, 'change BP to 130 by 80 and pulse to 88'), ['BP 130/80 mmHg', 'Pulse 88/min']);
});

test('A vital is never added as a medicine, and real medicines still are', () => {
  for (const s of ['add temperature 101', 'add BP 130 by 80', 'add weight 68 kg', 'add pulse 88', 'add sugar 140', 'BP should be 130 by 80', 'change pulse to 88']) {
    assert.notEqual(parseCommand(s, consult).type, 'addMeds', s);
    assert.ok(!/strength/i.test(parseCommand(s, consult).ask || ''), s); // not "Please say the strength with its unit"
  }
  assert.equal(parseCommand('add Paracetamol 650 mg twice a day for 3 days', consult).type, 'addMeds');
  assert.equal(parseCommand('add vitamin c 500 mg once daily for 10 days', consult).type, 'addMeds');
});

test('Removing a vital by voice', () => {
  for (const [s, label] of [['remove pulse', 'Pulse'], ['delete BP', 'BP'], ['delete the BP reading', 'BP'], ['clear temperature', 'Temperature'],
    ['remove blood sugar', 'Blood sugar'], ['ClinVox, remove pulse', 'Pulse'], ['BP hatao', 'BP'], ['pulse teeseyandi', 'Pulse'], ['remove oxygen', 'SpO2']]) {
    assert.deepEqual(parseCommand(s, intake), { type: 'removeFinding', label }, s);
  }
  // a medicine is still removed as a medicine
  const withMed = { ...consult, medications: [{ drug: 'Paracetamol', strength: 650, unit: 'mg', frequency: 'twice daily', durationDays: 3 }] };
  assert.equal(parseCommand('remove paracetamol', withMed).type, 'removeMed');
});
