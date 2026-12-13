// Advice said on the review screen, as server speech (Sarvam) writes it: it goes to Advice in the doctor's words,
// never to complaints or medicines.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, parseTranscript, adviceWords } from '../public/js/parser.js';

const record = { kind: 'consult', complaints: [{ symptom: 'Fever', durationDays: 2 }], findings: [], advice: [], notes: '',
  medications: [{ drug: 'Paracetamol', strength: 650, unit: 'mg', frequency: 'once daily', durationDays: 4 }] };
const lc = (s) => s.toLowerCase();

test('advice commands keep the words after "advice", whatever punctuation speech adds', () => {
  for (const [said, words] of [
    ['Advice, drink plenty of water.', 'drink plenty of water'],
    ['Advice. Drink plenty of water.', 'drink plenty of water'],
    ['Add advice, avoid cold drinks.', 'avoid cold drinks'],
    ['Advise him to avoid spicy food.', 'avoid spicy food'],
    ['Advised to take rest and drink fluids.', 'take rest and drink fluids'],
    ['advice: avoid oily food', 'avoid oily food'],
  ]) assert.deepEqual(parseCommand(lc(said), record), { type: 'advice', text: words }, said);
});

test('"Advice" alone (said before a pause) asks for the words', () => {
  for (const said of ['Advice.', 'advice', 'Add advice', 'Advice:']) assert.deepEqual(parseCommand(lc(said), record), { type: 'advice', text: '' }, said);
  assert.equal(adviceWords('Advice.'), '');
});

test('advice is never a complaint or a medicine', () => {
  for (const said of ['Avoid oily food and cold drinks.', 'Avoid cold drinks.', 'Do not drink cold water.', "Don't eat outside food.",
    'Sponging if fever is high.', 'Monitor BP at home.', 'Keep the wound clean and dry.', 'Wear a mask.', 'Apply ice pack on the knee.',
    'Elevate the leg.', 'Physiotherapy exercises daily.', 'Yoga daily.', 'Tepid sponging.']) {
    const r = parseTranscript(said, { expectName: false });
    assert.deepEqual([r.complaints, r.medications], [[], []], said);
    assert.equal(r.advice.length, 1, said);
    assert.equal(parseCommand(lc(said), record).type, 'unknown', said); // read like dictation: it lands in Advice
  }
  // A cold the patient has is still a complaint; a cream to apply is still a medicine, with no stray advice.
  assert.deepEqual(parseTranscript('Fever and cold for 3 days', { expectName: false }).complaints.map((c) => c.symptom), ['Fever', 'Cold / runny nose']);
  const cream = parseTranscript('Apply Mupirocin ointment twice daily for 5 days', { expectName: false });
  assert.deepEqual([cream.medications.map((m) => m.drug), cream.advice], [['Mupirocin'], []]);
  assert.equal(parseTranscript('Montelukast 10 mg at night', { expectName: false }).medications[0].drug, 'Montelukast');
  assert.deepEqual(parseTranscript('monitor bp at home', { expectName: false }).advice, ['Monitor BP at home']);
});
