// Hands-free mode: the wake phrases heard on the desk (parseWake) and the phrases that end a dictation
// (stripEndPhrase). Both are pure functions in parser.js; app.js only wires them to the microphone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWake, stripEndPhrase, heardWakeWord } from '../public/js/parser.js';

const doctor = { role: 'doctor' };
const nurse = { role: 'nurse' };
const intent = (text, opts) => parseWake(text, opts)?.intent ?? null;

test('doctor desk: "ClinVox, next patient" and "ClinVox, walk-in" in English, Hindi and Telugu', () => {
  for (const t of ['ClinVox, next patient', 'clinvox next patient', 'ClinVox call next', 'ClinVox, call the next patient', 'ClinVox call next patient',
    'ClinVox next patient please', 'ClinVox, next', 'Hey ClinVox, next patient', 'ClinVox agla patient', 'ClinVox, next patient pilavandi',
    'ClinVox agle patient ko bulao', 'क्लिनवॉक्स अगला पेशेंट', 'क्लिनवॉक्स, नेक्स्ट पेशेंट', 'క్లిన్వాక్స్ నెక్స్ట్ పేషెంట్', 'క్లిన్వాక్స్ నెక్స్ట్ పేషెంట్ పిలవండి']) {
    assert.equal(intent(t, doctor), 'next', t);
  }
  for (const t of ['ClinVox, walk-in', 'ClinVox walk in', 'clinvox walkin', 'ClinVox new patient', 'ClinVox, new consultation', 'ClinVox please walk in',
    'ClinVox naya patient', 'क्लिनवॉक्स वॉक इन', 'క్లిన్వాక్స్ కొత్త పేషెంట్']) {
    assert.equal(intent(t, doctor), 'walkin', t);
  }
});

test('nurse desk: "ClinVox, new patient" and "ClinVox, print"', () => {
  for (const t of ['ClinVox, new patient', 'ClinVox new intake', 'ClinVox new patient intake', 'clinvox naya patient', 'clinvox kotha patient',
    'क्लिनवॉक्स नया पेशेंट', 'క్లిన్వాక్స్ కొత్త పేషెంట్', 'ClinVox, new patient please']) {
    assert.equal(intent(t, nurse), 'intake', t);
  }
  for (const t of ['ClinVox print', 'ClinVox, print next', 'clinvox print the next one', 'క్లిన్వాక్స్ ప్రింట్', 'क्लिनवॉक्स प्रिंट']) {
    assert.equal(intent(t, nurse), 'print', t);
  }
});

test('both desks: "stop listening" / "hands-free off" turn hands-free off', () => {
  for (const opts of [doctor, nurse, {}]) {
    for (const t of ['ClinVox, stop listening', 'ClinVox hands-free off', 'ClinVox hands free off', 'clinvox handsfree off', 'ClinVox, turn off hands-free']) {
      assert.equal(intent(t, opts), 'off', `${t} ${JSON.stringify(opts)}`);
    }
  }
});

test('the wake word as speech recognition hears it', () => {
  for (const w of ['ClinVox', 'clinvox', 'Clin Vox', 'Clin-Vox', 'clinvoks', 'klinvox', 'clean vox', 'clinic vox', 'clean box', 'clin box', 'clinbox',
    'क्लिनवॉक्स', 'क्लिनवोक्स', 'क्लिन वॉक्स', 'క్లిన్వాక్స్', 'క్లిన్ వాక్స్']) {
    assert.equal(intent(`${w}, next patient`, doctor), 'next', w);
    assert.equal(intent(`${w} new patient`, nurse), 'intake', w);
  }
});

test('the wake word alone wakes ClinVox; the next command may then skip it', () => {
  for (const t of ['ClinVox', 'ClinVox.', 'Hey ClinVox', 'ClinVox please', 'OK ClinVox', 'क्लिनवॉक्स', 'క్లిన్వాక్స్']) {
    assert.deepEqual(parseWake(t, doctor), { intent: 'wake' }, t);
    assert.deepEqual(parseWake(t, nurse), { intent: 'wake' }, t);
  }
  // within the "Yes?" window one command counts without the wake word
  assert.deepEqual(parseWake('next patient', { role: 'doctor', awake: true }), { intent: 'next' });
  assert.deepEqual(parseWake('walk in', { role: 'doctor', awake: true }), { intent: 'walkin' });
  assert.deepEqual(parseWake('new patient', { role: 'nurse', awake: true }), { intent: 'intake' });
  assert.deepEqual(parseWake('ClinVox new patient', { role: 'nurse', awake: true }), { intent: 'intake' });
  // …but not anything else, and not outside that window
  assert.equal(parseWake('yes', { role: 'doctor', awake: true }), null); // the app's own "Yes?"
  assert.equal(parseWake('next patient please come in', { role: 'doctor', awake: true }), null);
  assert.equal(parseWake('next patient', doctor), null);
});

test('without the wake word at the start, nothing is a command', () => {
  for (const t of ['next patient please come in', 'next patient', 'call next', 'new patient', 'walk in', 'print', 'stop listening',
    'please print the report', 'agla patient', 'the next patient is my cousin', 'I told ClinVox next patient', 'so clinvox next patient',
    'क्लिनिक में अगला पेशेंट', '', '   ', null, undefined]) {
    assert.equal(parseWake(t, doctor), null, String(t));
    assert.equal(parseWake(t, nurse), null, String(t));
  }
});

test('the wake word followed by something that is not a command is ignored', () => {
  for (const t of ['ClinVox next patient please come in', 'ClinVox what is the time', 'ClinVox save', 'ClinVox discard', 'clean box of gloves please',
    'ClinVox new patient and print', 'ClinVox ClinVox next patient next patient', 'clinic visit next week', 'ClinVox, next patient is waiting outside']) {
    assert.equal(parseWake(t, doctor), null, t);
    assert.equal(parseWake(t, nurse), null, t);
  }
});

test('commands belong to their desk', () => {
  assert.equal(parseWake('ClinVox next patient', nurse), null);
  assert.equal(parseWake('ClinVox call next', nurse), null);
  assert.equal(parseWake('ClinVox walk in', nurse), null);
  assert.equal(parseWake('ClinVox print', doctor), null);
  assert.equal(parseWake('ClinVox new intake', doctor), null);
  assert.equal(parseWake('ClinVox new patient', {}), null); // no role chosen yet
  assert.deepEqual(parseWake('ClinVox new patient', doctor), { intent: 'walkin' });
  assert.deepEqual(parseWake('ClinVox new patient', nurse), { intent: 'intake' });
});

test('stripEndPhrase: an end phrase at the end ends the dictation and is removed', () => {
  const cases = [
    ['Patient Rajesh, 42, fever for three days; Azithromycin 500 mg once daily for five days, review in four days. Done.',
      'Patient Rajesh, 42, fever for three days; Azithromycin 500 mg once daily for five days, review in four days.'],
    ['Paracetamol 650 mg SOS done', 'Paracetamol 650 mg SOS'],
    ['Paracetamol 650 mg SOS, done, thank you', 'Paracetamol 650 mg SOS'],
    ["review in two weeks that's all", 'review in two weeks'],
    ['review in two weeks, that is all.', 'review in two weeks'],
    ['Cetirizine 10 mg at night for 5 days finish', 'Cetirizine 10 mg at night for 5 days'],
    ['Cetirizine 10 mg at night for 5 days finished', 'Cetirizine 10 mg at night for 5 days'],
    ['Metformin 500 twice daily end dictation', 'Metformin 500 twice daily'],
    ['Metformin 500 twice daily stop dictation please', 'Metformin 500 twice daily'],
    ['do din se pet dard, Ondansetron 4 mg BD ho gaya', null], // "BD ho gaya": not after an end word, see below
    ['Ondansetron 4 mg BD for two days, ho gaya', 'Ondansetron 4 mg BD for two days'],
    ['Ondansetron 4 mg BD for two days bas ho gaya', 'Ondansetron 4 mg BD for two days'],
    ['Ondansetron 4 mg BD for two days bas', 'Ondansetron 4 mg BD for two days'],
    ['Ondansetron 4 mg BD for two days bas itna', 'Ondansetron 4 mg BD for two days'],
    ['Metformin 500 mg twice daily continue cheyyandi aipoyindi', 'Metformin 500 mg twice daily continue cheyyandi'],
    ['Metformin 500 mg twice daily continue cheyyandi ayipoyindi', 'Metformin 500 mg twice daily continue cheyyandi'],
    ['Metformin 500 mg twice daily continue cheyyandi chaalu', 'Metformin 500 mg twice daily continue cheyyandi'],
    ['Metformin 500 mg twice daily continue cheyyandi inthe', 'Metformin 500 mg twice daily continue cheyyandi'],
    ['ClinVox, done', ''],
    ['review in four days clin vox done', 'review in four days'],
    ['done', ''],
    ["That's all.", ''],
  ];
  for (const [input, want] of cases) {
    const got = stripEndPhrase(input);
    if (want === null) assert.deepEqual(got, { text: input, ended: false }, input);
    else assert.deepEqual(got, { text: want, ended: true }, input);
  }
});

test('stripEndPhrase: Hindi and Telugu script', () => {
  assert.deepEqual(stripEndPhrase('दो दिन से पेट दर्द, ओंडांसेट्रॉन 4 mg, हो गया'), { text: 'दो दिन से पेट दर्द, ओंडांसेट्रॉन 4 mg', ended: true });
  assert.deepEqual(stripEndPhrase('दो दिन से पेट दर्द बस'), { text: 'दो दिन से पेट दर्द', ended: true });
  assert.deepEqual(stripEndPhrase('दो दिन से पेट दर्द बस इतना'), { text: 'दो दिन से पेट दर्द', ended: true });
  assert.deepEqual(stripEndPhrase('రెండు వారాల్లో రివ్యూ అయిపోయింది'), { text: 'రెండు వారాల్లో రివ్యూ', ended: true });
  assert.deepEqual(stripEndPhrase('రెండు వారాల్లో రివ్యూ చాలు'), { text: 'రెండు వారాల్లో రివ్యూ', ended: true });
  assert.deepEqual(stripEndPhrase('రెండు వారాల్లో రివ్యూ ఇంతే'), { text: 'రెండు వారాల్లో రివ్యూ', ended: true });
  assert.deepEqual(stripEndPhrase('बुखार कम हो गया'), { text: 'बुखार कम हो गया', ended: false });
});

test('stripEndPhrase: the same words used inside the dictation do not end it', () => {
  for (const t of ['chest x-ray done', 'CBC test done', 'dressing done', 'it has been done', 'ECG was done', 'finish the course',
    'please finish', 'antibiotics course finished', 'bukhar kam ho gaya', 'pet dard theek ho gaya', 'teen din ho gaya', '3 din ho gaya',
    'BP ki dawai chalu', 'Amlodipine chalu', 'Amlodipine 5 mg chalu', 'mandulu aipoyindi', 'done with the x-ray, now Paracetamol 650',
    'review in four days', 'Sunita ji', 'thank you', '', 'done and dusted 5 days Paracetamol']) {
    assert.deepEqual(stripEndPhrase(t), { text: t, ended: false }, t);
  }
});

test('stripEndPhrase: "done" after a test or scan name of several words is a result, not the end', () => {
  for (const t of ['Patient Ramesh, 45, fever for 3 days, Paracetamol 650 mg twice daily for 5 days, USG abdomen done', 'chest X ray done',
    'X-ray chest done', 'thyroid profile done', 'HbA1c done', 'urine routine done', 'RT-PCR done', 'RT PCR done', 'MRI brain done',
    'Pap smear done', 'lipid profile already done', 'CT head done', '2D echo done']) {
    assert.deepEqual(stripEndPhrase(t), { text: t, ended: false }, t);
  }
  // after a pause (written as punctuation), or with the test further back in the sentence, "done" still ends it
  assert.deepEqual(stripEndPhrase('USG abdomen, done'), { text: 'USG abdomen', ended: true });
  assert.deepEqual(stripEndPhrase('USG abdomen normal. Paracetamol 650 mg SOS for 3 days done'), { text: 'USG abdomen normal. Paracetamol 650 mg SOS for 3 days', ended: true });
  assert.deepEqual(stripEndPhrase('CBC, review in four days done'), { text: 'CBC, review in four days', ended: true });
});

test('stripEndPhrase: Hindi "chalu" (continue) after a dose or timing word does not end it', () => {
  for (const t of ['Amlodipine 5 mg once daily chalu', 'Metformin 500 BD chalu', 'Telma 40 roz chalu', 'Thyronorm 50 mcg subah chalu',
    'Metformin 500 mg after food chalu', 'Paracetamol 650 चालू']) {
    assert.deepEqual(stripEndPhrase(t), { text: t, ended: false }, t);
  }
  assert.deepEqual(stripEndPhrase('Metformin 500 BD, chaalu'), { text: 'Metformin 500 BD', ended: true });
});

test('stripEndPhrase: an end phrase said on its own after a pause (a new finished phrase) ends it', () => {
  // app.js passes where the newest finished phrase starts; the recogniser finishing a phrase means the doctor paused
  const after = (before, said) => stripEndPhrase(`${before} ${said}`, { pauseAt: before.length + 1 });
  assert.deepEqual(after('Ondansetron 4 mg BD for two days', 'ho gaya'), { text: 'Ondansetron 4 mg BD for two days', ended: true });
  assert.deepEqual(after('Paracetamol 650', 'chaalu'), { text: 'Paracetamol 650', ended: true });
  assert.deepEqual(after('USG abdomen', 'done'), { text: 'USG abdomen', ended: true });
  assert.deepEqual(after('review in four days', 'ClinVox done'), { text: 'review in four days', ended: true });
  // within one phrase the content rules still apply
  for (const [before, said] of [['fever since', 'bukhar kam ho gaya'], ['Amlodipine', '5 mg chalu'], ['history', 'USG abdomen done'], ['Paracetamol 650', 'mg']]) {
    assert.deepEqual(after(before, said), { text: `${before} ${said}`, ended: false }, said);
  }
  // without a pause marker nothing changes
  assert.deepEqual(stripEndPhrase('Ondansetron 4 mg BD for two days ho gaya'), { text: 'Ondansetron 4 mg BD for two days ho gaya', ended: false });
});

test('English words in Devanagari / Telugu script: wake commands and end phrases', () => {
  for (const opts of [doctor, nurse]) {
    for (const t of ['क्लिनवॉक्स हैंड्स फ्री ऑफ', 'క్లిన్వాక్స్ హ్యాండ్స్ ఫ్రీ ఆఫ్', 'క్లిన్వాక్స్ స్టాప్ లిజనింగ్', 'क्लिनवॉक्स स्टॉप लिसनिंग']) {
      assert.equal(intent(t, opts), 'off', t);
    }
  }
  assert.equal(intent('క్లిన్వాక్స్ వాక్ ఇన్', doctor), 'walkin');
  assert.equal(intent('క్లిన్వాక్స్ ప్రింట్ నెక్స్ట్', nurse), 'print');
  assert.equal(intent('क्लिनवॉक्स प्रिंट नेक्स्ट', nurse), 'print');
  for (const [t, want] of [['రెండు వారాల్లో రివ్యూ అంతే', 'రెండు వారాల్లో రివ్యూ'], ['पांच दिन, डन', 'पांच दिन'], ['पांच दिन दैट्स ऑल', 'पांच दिन'],
    ['पांच दिन स्टॉप डिक्टेशन', 'पांच दिन'], ['पांच दिन फिनिश', 'पांच दिन']]) {
    assert.deepEqual(stripEndPhrase(t), { text: want, ended: true }, t);
  }
  // "అంటే" (that means) romanizes like "అంతే" (that's all) but is not an end phrase; nor is the name "Dan"
  for (const t of ['రెండు వారాల్లో రివ్యూ అంటే', 'Patient Dan', 'ante cibum']) assert.deepEqual(stripEndPhrase(t), { text: t, ended: false }, t);
});

test('stripEndPhrase keeps everything before the end phrase exactly as dictated', () => {
  const said = 'Patient Lakshmi garu, 58, sugar levels ekkuva ga unnayi;\nMetformin 500 mg twice daily after food continue cheyyandi';
  assert.deepEqual(stripEndPhrase(`${said}, inthe.`), { text: said, ended: true });
  assert.deepEqual(stripEndPhrase(said), { text: said, ended: false });
  assert.deepEqual(stripEndPhrase(null), { text: '', ended: false });
});

// Speech recognition writes large numbers with thousands separators ("60,000 units", "1,000 mg").
test('thousands separators are one number, a spoken list is not', async () => {
  const { parseTranscript } = await import('../public/js/parser.js');
  const med = (t) => parseTranscript(`Patient Arun, 50, ${t}`).medications[0];
  assert.equal(med('Vitamin D3 60,000 units once weekly for 8 weeks').strength, 60000);
  assert.equal(med('Paracetamol 1,000 mg twice daily for 3 days').strength, 1000);
  assert.equal(med('Vitamin D3 1,00,000 units once').strength, 100000);
  assert.equal(med('Paracetamol 500, no, 650 mg twice daily for 3 days').strength, 650);
});

test('Nurse: "print and hand over" and "hand over" by voice, in English, Hindi and Telugu', () => {
  const nurse = (s) => parseWake(s, { role: 'nurse', awake: true })?.intent ?? null;
  for (const s of ['print and hand over', 'ClinVox print and hand over', 'प्रिंट करो और हैंड ओवर करो', 'प्रिंट करके दे दो',
    'print aur de do', 'ప్రింట్ చేసి ఇవ్వండి', 'ప్రింట్ చేసి హ్యాండ్ ఓవర్ చేయండి']) assert.equal(nurse(s), 'printHandover', s);
  for (const s of ['hand over', 'handed over', 'हैंड ओवर', 'पेशेंट को दे दो', 'హ్యాండ్ ఓవర్', 'ఇచ్చేశాను']) assert.equal(nurse(s), 'handover', s);
  for (const s of ['print', 'print it', 'ClinVox print']) assert.equal(nurse(s), 'print', s);
  assert.equal(parseWake('hand over', { role: 'doctor', awake: true }), null); // the doctor never hands over
  assert.equal(parseWake('hand over', { role: 'nurse' }), null); // hands-free: only after "ClinVox"
});

test('"Explain to the patient" and "pharmacist check" in Devanagari and Telugu script', () => {
  for (const t of ['క్లిన్‌వాక్స్ ఎక్స్‌ప్లెయిన్ టు ది పేషెంట్', 'క్లిన్‌వాక్స్ ఎక్స్‌ప్లెయిన్', 'क्लिनवॉक्स एक्सप्लेन टू द पेशेंट', 'ClinVox explain to the patient']) {
    assert.equal(intent(t, doctor), 'explain', t);
    assert.equal(intent(t, nurse), 'explain', t);
  }
  for (const t of ['क्लिनवॉक्स फार्मासिस्ट चेक', 'క్లిన్‌వాక్స్ ఫార్మసిస్ట్ చెక్', 'क्लिनवॉक्स फार्मेसी चेक', 'క్లిన్‌వాక్స్ ఫార్మసీ చెక్', 'ClinVox pharmacist check', 'ClinVox pharmacist', 'ClinVox pharmacy mode']) {
    assert.equal(intent(t, doctor), 'dispense', t);
    assert.equal(intent(t, nurse), 'dispense', t);
  }
  // still not commands
  for (const t of ['ClinVox pharmacist is late', 'ClinVox check the weather', 'pharmacist check']) assert.equal(intent(t, doctor), null, t);
});

test('heardWakeWord: the wake word started the phrase, whether or not a command followed', async () => {
  const { heardWakeWord } = await import('../public/js/parser.js');
  for (const t of ['ClinVox what is the time', 'clean box next patient please come in', 'క్లిన్‌వాక్స్ ఏమిటి', 'Okay ClinVox']) assert.equal(heardWakeWord(t), true, t);
  for (const t of ['next patient', 'so ClinVox next patient', 'I told ClinVox next patient', '', null]) assert.equal(heardWakeWord(t), false, String(t));
});

test('more ways Chrome writes the wake word: singular endings, "Klein", an l or r after the v, u for o', () => {
  for (const w of ['clean walk', 'clean work', 'clean book', 'clinvok', 'Klein box', 'Kline box', 'clean blocks', 'clean flux', 'clean bucks', 'clin vux', 'Klinvok']) {
    assert.equal(intent(`${w} next patient`, doctor), 'next', w);
    assert.equal(intent(`${w}, new patient`, nurse), 'intake', w);
  }
  // still not the wake word
  for (const t of ['clean water next patient', 'clinic visit next patient', 'clean bowl next patient', 'clinics next patient', 'clean booking next patient', 'Klein next patient']) {
    assert.equal(intent(t, doctor), null, t);
  }
});

test('parseWakeAlternatives: the first of the browser\'s guesses that is a command wins', async () => {
  const { parseWakeAlternatives } = await import('../public/js/parser.js');
  assert.deepEqual(parseWakeAlternatives(['clean water next patient', 'clean box next patient', 'clean box next patient please'], doctor),
    { hit: { intent: 'next' }, text: 'clean box next patient' });
  assert.deepEqual(parseWakeAlternatives(['ClinVox next patient'], doctor), { hit: { intent: 'next' }, text: 'ClinVox next patient' });
  assert.equal(parseWakeAlternatives(['next patient', 'clean water next patient'], doctor), null);
  assert.equal(parseWakeAlternatives([], doctor), null);
  assert.deepEqual(parseWakeAlternatives('ClinVox', doctor), { hit: { intent: 'wake' }, text: 'ClinVox' });
});

test('"Sarvam" is a second wake word that asks for Sarvam speech', () => {
  for (const s of ['Sarvam, next patient', 'Hey Sarvam next patient', 'sarwam next patient', 'Survam, next patient', 'sarvan next patient', 'सर्वम नेक्स्ट पेशेंट', 'హే సర్వం next patient']) {
    assert.deepEqual(parseWake(s, { role: 'doctor' }), { intent: 'next', wakeWord: 'sarvam' }, s);
  }
  assert.deepEqual(parseWake('Sarvam, walk in', { role: 'doctor' }), { intent: 'walkin', wakeWord: 'sarvam' });
  assert.deepEqual(parseWake('Sarvam new patient', { role: 'nurse' }), { intent: 'intake', wakeWord: 'sarvam' });
  assert.deepEqual(parseWake('Sarvam', { role: 'doctor' }), { intent: 'wake', wakeWord: 'sarvam' });
  assert.deepEqual(parseWake('Sarvam, explain in Hindi', { role: 'nurse' }), { intent: 'explain', lang: 'hi', wakeWord: 'sarvam' });
  // "ClinVox" stays as it was: no wakeWord key.
  assert.deepEqual(parseWake('ClinVox, next patient', { role: 'doctor' }), { intent: 'next' });
  // Not said to the app.
  for (const s of ['server next patient', 'next patient Sarvam', 'serum next patient', 'Sarvam is a company']) {
    assert.equal(parseWake(s, { role: 'doctor' }), null, s);
  }
  assert.equal(heardWakeWord('Sarvam something'), true);
  // "Sarvam, done" ends a dictation like "ClinVox, done", and the wake word goes too.
  assert.deepEqual(stripEndPhrase('fever for three days. Sarvam, done'), { text: 'fever for three days.', ended: true });
});

test('"ClinVox, use Sarvam" / "use browser" switch the speech engine on either desk', () => {
  for (const s of ['ClinVox, use Sarvam', 'ClinVox switch to Sarvam', 'ClinVox listen with sarvam', 'Sarvam, use Sarvam', 'ClinVox use survam speech']) {
    assert.equal(intent(s, doctor), 'useSarvam', s);
    assert.equal(intent(s, nurse), 'useSarvam', s);
  }
  for (const s of ['ClinVox, use browser', 'ClinVox switch to Chrome', 'ClinVox use the browser speech', 'ClinVox, use normal', 'Sarvam, use browser']) {
    assert.equal(intent(s, doctor), 'useBrowser', s);
  }
  assert.equal(intent('use Sarvam', doctor), null); // the wake word is needed
});
