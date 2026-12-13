// ClinVox: on-device extraction. No network, no API key.
// Turns a spoken consultation summary in English, Hindi + English or Telugu + English
// into a structured record that the doctor reviews before anything is saved.

import { FORMULARY, emptyRecord, applyUnitAssumptions, normalizeUnit, normalizePhone, soundAlikeFor } from './clinical.js';
import { romanizeIndic, skeleton } from './translit.js';
import { KNOWN_DRUGS } from './known-drugs.js';

// ---------- vocabulary ----------
const DAY_UNITS = 'days?|din|dino|dinon|roju|rojuluga|rojulaga|rojulu|rojula';
const WEEK_UNITS = 'weeks?|wks?|hafte|hafta|haftey|haftay|vaaram|varam|varalu|vaaralu|varala';
const MONTH_UNITS = 'months?|mahine|mahina|nelalu|nela|nelala';
const TIME_UNITS = `${DAY_UNITS}|${WEEK_UNITS}|${MONTH_UNITS}`;
const COUNT_UNITS = 'baar|bar|sarlu|sarle|sarla|times';
const AGE_UNITS = 'years?\\s*old|years?|yrs?|y/o|saal|sal|varsham|samvatsaralu|ella|endlu';
// Tablets per dose: "2 tablets", "do goli", "rendu matralu", "ek capsule".
const TABLET_UNITS = 'tablets?|tabletlu|tabs?|goli|goliyan|goliyaan|golis|capsules?|caps?|matralu|matra|maatralu|maatra|billalu|billa|pills?';

const EN_UNITS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
};
const EN_TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const EN_WORDS = [...Object.keys(EN_UNITS), ...Object.keys(EN_TENS), 'hundred', 'thousand'].join('|');
const EN_WORDS_FOR_BP = EN_WORDS;
const EN_UNITS_FOR_BP = EN_UNITS;
const DIGIT_NAMES = 'zero|one|two|three|four|five|six|seven|eight|nine';
// ---------- vitals as speech recognition writes them ----------
// Words between a vital and its value: "BP is 130 by 80", "BP: 130/80", "change pulse to 88", "BP should be 120 by 80".
const VITAL_LINK = '(?:\\s*(?:[:=-]|\\b(?:is|was|of|to|now|should be|reading|at)\\b))*\\s*';
// Between the two BP numbers: "by", "over", "/", and as Chrome writes them: "upon", "on", "slash", "x", "-", Hindi "bata".
const BP_SEP = '(?:\\/|-|\\b(?:by|over|upon|on|slash|x|bata|batta|bar|bye|buy|bi|bai|baay)\\b)';
const BP_AT = `\\bbp${VITAL_LINK}`;
const TEEN_WORDS = 'ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen';
// Before number words become digits: "B P", "b.p.", "bipi" are BP; "BP one ten by seventy" is 110/70 (not 11);
// "BP 130 by eight zero" is 130/80 (not 8).
function bpWords(t) {
  t = t.replace(new RegExp(`\\b(?:b\\s*\\.\\s*p\\b\\.?|b\\s+p\\b|bipi|bee\\s?pee|bi\\s?pee)(?=[\\s:=-]*(?:(?:is|was|of|reading)\\s+)?(?:\\d|(?:${EN_WORDS_FOR_BP})\\b))`, 'gi'), 'BP');
  t = t.replace(new RegExp(`(${BP_AT})(one|two)[\\s-]+(${TEEN_WORDS})\\b`, 'gi'), (m, lead, a, b) => `${lead}${EN_UNITS_FOR_BP[a.toLowerCase()] * 100 + EN_UNITS_FOR_BP[b.toLowerCase()]}`);
  return t.replace(new RegExp(`(${BP_AT}\\d{2,3}\\s*${BP_SEP}\\s*)(${DIGIT_NAMES})[\\s-]+(${DIGIT_NAMES})\\b(?![\\s-]+(?:${DIGIT_NAMES})\\b)`, 'gi'),
    (m, lead, a, b) => `${lead}${EN_UNITS_FOR_BP[a.toLowerCase()]}${EN_UNITS_FOR_BP[b.toLowerCase()]}`);
}
// After: Chrome writes "one thirty" as a time ("BP 1:30 by 80") or apart ("BP 1 30 by 80"); Hindi "एक सौ तीस"
// comes back "ek 130" and Telugu "నూట ముప్పై" (a hundred and thirty) "nuta 30". All are 130.
function bpDigits(t) {
  t = t.replace(/\bnuta\s+(\d{1,2})\b/gi, (m, n) => String(100 + Number(n)));
  t = t.replace(new RegExp(`(${BP_AT})(?:ek|one|a)\\s+(\\d{3})\\b`, 'gi'), '$1$2');
  return t.replace(new RegExp(`(${BP_AT})([12])\\s*[:.\\s]\\s*(\\d{2})(?=\\s*${BP_SEP}\\s*\\d|\\s+\\d{2,3}\\b)`, 'gi'), '$1$2$3');
}

const EN_NUMBER_RE = new RegExp(`\\b(?:${EN_WORDS})(?:(?:\\s+|-)(?:and\\s+)?(?:${EN_WORDS}))*\\b`, 'gi');

// Hindi and Telugu number words are only converted when a unit follows ("do din", "rendu rojulu"),
// so everyday words like "do" are left alone.
const IN_NUMBERS = {
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, chhe: 6, chhah: 6, saat: 7, aath: 8, nau: 9, das: 10,
  okati: 1, oka: 1, rendu: 2, moodu: 3, mudu: 3, naalugu: 4, nalugu: 4, aidu: 5, ayidu: 5, aaru: 6, edu: 7,
  enimidi: 8, tommidi: 9, padi: 10,
};
const IN_NUMBER_RE = new RegExp(`\\b(${Object.keys(IN_NUMBERS).join('|')})\\s+(${TIME_UNITS}|${COUNT_UNITS}|${AGE_UNITS}|${TABLET_UNITS})\\b`, 'gi');

// A mobile number read out digit by digit, in English, Hindi or Telugu: "mobile nine eight seven ...".
const DIGIT_WORDS = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  shunya: '0', shuny: '0', shoonya: '0', ek: '1', do: '2', teen: '3', char: '4', chaar: '4', paanch: '5', panch: '5', chhe: '6', chhah: '6', che: '6', saat: '7', aath: '8', nau: '9',
  sunna: '0', sunnaa: '0', okati: '1', rendu: '2', moodu: '3', mudu: '3', naalugu: '4', nalugu: '4', aidu: '5', ayidu: '5', aaru: '6', edu: '7', enimidi: '8', tommidi: '9',
};
const DIGIT_WORD = `(?:\\d|${Object.keys(DIGIT_WORDS).join('|')})`; // Hindi script comes back half digits, half words
const PHONE_WORDS_RE = new RegExp(`\\b((?:phone|mobile|contact|cell)(?:\\s+(?:number|no|nambar|nembar))?(?:\\s+(?:is|hai))?\\s*:?\\s+)(${DIGIT_WORD}(?:[\\s,-]+${DIGIT_WORD}){9})\\b`, 'gi');

const LONE_PHONE_RE = new RegExp(`(?<![\\w-])\\s*${DIGIT_WORD}(?:[\\s,.-]+${DIGIT_WORD}){9}(?![\\w-]|[\\s,.-]+${DIGIT_WORD}\\b)`, 'gi');

// Dosing patterns read out digit by digit: "one zero one" = 1-0-1 (not 1+0+1 = 2).
const SPELLED_DOSE = { zero: '0', one: '1', two: '2', half: '½' };
const SPELLED_PATTERN_RE = /(?<![\w-]|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|half)[\s-]+)\b(zero|one|two|half)[\s-]+(zero|one|two|half)[\s-]+(zero|one|two|half)\b(?![\s-]+(?:zero|one|two|three|four|five|six|seven|eight|nine|half)\b)/gi;
// Speech recognition writes "1-0-1" as "1 0 1". Only three lone digits count, so a mobile number
// read digit by digit ("9 8 7 6 ...") is never taken for a dosing pattern.
const SPACED_PATTERN_RE = /(?<![\w./½¼-]|(?:^|\s)[\d½¼]\s+)([012½])\s+([012½])\s+([012½])(?![\w./½¼-]|\s+[\d½¼])/g;
// Dosing codes spelled out by speech recognition: "bee dee" = BD, "tee dee es" = TDS.
const PHONETIC_CODES = [
  [/\bbee\s+(?:aye|eye|ai)\s+dee\b/gi, 'BID'], [/\bbee\s+dee\b/gi, 'BD'],
  [/\btee\s+(?:aye|eye|ai)\s+dee\b/gi, 'TID'], [/\btee\s+dee\s+(?:es|ess|yes)\b/gi, 'TDS'],
  [/\b(?:queue|cue|kyu)\s+(?:aye|eye|ai)\s+dee\b/gi, 'QID'], [/\b(?:queue|cue|kyu)\s+dee\s+(?:es|ess)\b/gi, 'QDS'],
  [/\b(?:oh|o)\s+dee\b/gi, 'OD'], [/\b(?:es|ess)\s+(?:oh|o)\s+(?:es|ess)\b/gi, 'SOS'], [/\b(?:aitch|ech)\s+(?:es|ess)\b/gi, 'HS'],
];
// The same codes as separate letters ("b d", "t. d. s.") only count right after a dose, so initials
// in a name ("B. D. Sharma") are left alone.
const LETTER_CODES = new Set(['bd', 'bid', 'tds', 'tid', 'od', 'qid', 'qds', 'sos', 'hs']);
const LETTER_CODE_RE = /(?<=(?:\d|\b(?:mg|mcg|ml|gm|g|iu|tablets?|tabs?|caps?|capsules?|goli))\s+)([a-z])\.?\s+([a-z])\.?(?:\s+([a-z])\.?)?(?![\w])/gi;
const FOLLOW_WORDS = 'review|follow[\\s-]?up|come back|come again|revisit|re-?visit|recheck|check[\\s-]?up|next visit|see me';
const FOLLOW_A_RE = new RegExp(`\\b((?:${FOLLOW_WORDS})\\s*(?:in|after|within|on)?)\\s+an?\\s+(week|month|day)\\b`, 'gi');
const FOLLOW_NEXT_RE = new RegExp(`\\b(${FOLLOW_WORDS})\\s+next\\s+(week|month)\\b`, 'gi');
// "vaaram tarvata", "hafte baad", "a week later": one week.
const BARE_LATER_RE = new RegExp(`(?<!\\d\\s*)(?:\\b(?:an?|one)\\s+)?\\b(${WEEK_UNITS}|${MONTH_UNITS})\\s+((?:ke\\s+)?baad|tarvata|taruvata|later)\\b`, 'gi');

const WEEK_RE = new RegExp(`^(?:${WEEK_UNITS})$`, 'i');
const MONTH_RE = new RegExp(`^(?:${MONTH_UNITS})$`, 'i');
export function unitToDays(u) {
  if (WEEK_RE.test(u)) return 7;
  if (MONTH_RE.test(u)) return 30;
  return 1;
}

// Numbers read out digit by digit, as Indian doctors often do: "six five zero mg" = 650 (not 6+5+0 = 11),
// "five zero zero" = 500, "one zero zero zero" = 1000, "five double zero" = 500. Joined when a strength unit
// follows, or when three or more digits are said and one is above 2 (dosing patterns "1-0-1" use only 0, 1, 2).
const ONE_DIGIT = { zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };
const ONE_DIGIT_WORD = Object.keys(ONE_DIGIT).join('|');
const DIGIT_SEQ_RE = new RegExp(`(?<![\\w-])((?:${ONE_DIGIT_WORD})(?:[\\s-]+(?:${ONE_DIGIT_WORD})){1,7})(?![\\w-])(?=(\\s*(?:mg|mcg|ml|milligrams?|micrograms?|iu|units?|g|gm|grams?)\\b)?)`, 'gi');
function joinDigitWords(t) {
  t = t.replace(new RegExp(`\\b(double|triple)\\s+(${ONE_DIGIT_WORD})\\b`, 'gi'), (m, k, d) => Array(/^double$/i.test(k) ? 2 : 3).fill(d).join(' '));
  return t.replace(DIGIT_SEQ_RE, (m, seq, unit, at, all) => {
    const words = seq.split(/[\s-]+/);
    // "six five zero three times a day": the last number goes with "times" / "days", not with the strength.
    const keepLast = !unit && words.length > 2 && /^\s+(?:times?|x|baar|bar|sarlu|days?|weeks?|months?|years?|tablets?|tabs?|capsules?|caps?|doses?|hours?|hourly|din|rojulu)\b/i.test(all.slice(at + m.length));
    let head = keepLast ? words.slice(0, -1) : words;
    let tail = keepLast ? [words[words.length - 1]] : [];
    // "five zero zero one zero one": 500, then the dosing pattern 1-0-1.
    if (!unit && !keepLast && head.length >= 5 && head.slice(-3).every((w) => /^(?:zero|oh|one|two)$/i.test(w))) { tail = head.slice(-3); head = head.slice(0, -3); }
    const ds = head.map((w) => ONE_DIGIT[w.toLowerCase()]);
    if (ds[0] === '0' || ds.length > 5) return m; // "oh one", or too long to be a strength: leave it
    if (unit || (ds.length >= 3 && ds.some((d) => Number(d) > 2))) return ds.join('') + (tail.length ? ` ${tail.join(' ')}` : '');
    return m;
  });
}

function wordsToNumber(phrase) {
  const words = phrase.toLowerCase().split(/[\s-]+/).filter((w) => w && w !== 'and');
  // Doses are often read colloquially: "six fifty" = 650, "two fifty" = 250.
  if (words.length === 2 && EN_UNITS[words[0]] > 0 && words[1] in EN_TENS) {
    return EN_UNITS[words[0]] * 100 + EN_TENS[words[1]];
  }
  let total = 0;
  let current = 0;
  for (const w of words) {
    if (w in EN_UNITS) current += EN_UNITS[w];
    else if (w in EN_TENS) current += EN_TENS[w];
    else if (w === 'hundred') current = (current || 1) * 100;
    else if (w === 'thousand') { total += (current || 1) * 1000; current = 0; }
  }
  return total + current;
}

// Speech recognition sometimes splits a long drug name in two, more so with an Indian accent:
// "para cetamol", "azithro mycin", "met formin", "panto prazole". Two words that join into a drug name
// in the list (exactly) are joined. Built on first use (clinical.js and this module import each other).
let joinableNames = null;
function joinSplitDrugNames(t) {
  if (!joinableNames) {
    joinableNames = new Set();
    for (const f of FORMULARY) for (const n of [f.name, ...f.aliases]) { const w = n.toLowerCase(); if (/^[a-z]{7,}$/.test(w)) joinableNames.add(w); }
  }
  return t.replace(/\b([a-z]{2,})\s+([a-z]{3,})\b/gi, (m, a, b) => (joinableNames.has((a + b).toLowerCase()) && !joinableNames.has(b.toLowerCase()) ? a + b : m));
}

export function normalizeText(input) {
  let t = ` ${romanizeIndic(String(input || ''))} `;
  t = t.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/ /g, ' ').replace(/×/g, ' x ');
  t = t.replace(/[‐-―−]/g, '-');
  t = joinSplitDrugNames(t);
  // Thousands separators written by speech recognition ("60,000 units", "1,000 mg", Indian "1,00,000"):
  // one number, not "60" followed by "000". Only digit groups with no space after the comma are joined,
  // so a spoken list such as "500, 650" stays two numbers.
  t = t.replace(/(?<![\d,.])(\d{1,2})((?:,\d{2})+),(\d{3})(?![\d,])/g, (m, a, b, c) => a + b.replace(/,/g, '') + c);
  t = t.replace(/(?<![\d,.])(\d{1,3})((?:,\d{3})+)(?![\d,])/g, (m, a, b) => a + b.replace(/,/g, ''));
  t = t.replace(/\b(?:(?:a|one)\s+)?fortnight\b/gi, '2 weeks');
  t = t.replace(/\bsaar(lu|le|la)\b/gi, 'sar$1'); // Telugu "rendu saarlu" = sarlu (times)
  // Indian English as speech recognition hears it: "tree times", "fife days".
  t = t.replace(/\btree\b(?=\s+(?:times?|days?|weeks?|months?|tablets?|tabs?|capsules?|doses?)\b)/gi, 'three');
  t = t.replace(/\bfife\b(?=\s+(?:times?|days?|weeks?|months?|tablets?|tabs?|capsules?|doses?|mg|ml)\b)/gi, 'five');
  t = t.replace(/\bfe+\s+male\b/gi, 'female'); // "fe male" is female, not male
  // Server speech (Sarvam) can run a number word and its unit together: "For ThreeDays", "twoweeks".
  t = t.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fourteen|fifteen|twenty|thirty)(days?|weeks?|months?|times|hours?)\b/gi, '$1 $2');
  t = t.replace(/(\d)\s*(by|over)\s*(?=\d)/gi, '$1 $2 '); // "BP 130By 80", "120over80"
  t = joinDigitWords(t);
  t = t.replace(SPELLED_PATTERN_RE, (m, a, b, c) => [a, b, c].map((w) => SPELLED_DOSE[w.toLowerCase()]).join('-'));
  t = t.replace(PHONE_WORDS_RE, (m, lead, digits) => lead + digits.toLowerCase().split(/[\s,-]+/).map((w) => DIGIT_WORDS[w] ?? w).join(''));
  // A mobile number read digit by digit without "phone" before it ("Ravi 35 male nine eight seven ..."):
  // exactly ten digits, one at a time, the first 6-9 as every Indian mobile number starts. Ten in a row is
  // never a dose or a duration.
  t = t.replace(LONE_PHONE_RE, (m) => {
    const ds = m.toLowerCase().split(/[\s,.-]+/).filter(Boolean).map((w) => DIGIT_WORDS[w] ?? w);
    return /^[6-9]\d{9}$/.test(ds.join('')) ? ` ${ds.join('')}` : m;
  });
  t = bpWords(t);
  // A count before "times" is never part of the dose: "six fifty three times a day" is 650 three times a day
  // (not 59), "five hundred three times a day" is 500 (not 503), "two fifty two times" is 250 twice (not 54).
  t = t.replace(/\b(one|two|three|four|five|six)(\s+times?\b)/gi, (m, n, rest) => `${EN_UNITS[n.toLowerCase()]}${rest}`);
  t = t.replace(EN_NUMBER_RE, (m) => String(wordsToNumber(m)));
  t = bpDigits(t);
  // Phone digits said in groups ("98 76 54 32 10", "9 8 7 6 5 4 3 2 1 0"): one 10-digit number.
  t = t.replace(/\b(phone|mobile|contact|cell)((?:\s+(?:number|no|nambar|nembar))?(?:\s+(?:is|hai))?\s*:?\s*)((?:\+?91[\s-]*)?(?:\d[\s,.-]*){9}\d)(?![\d])/gi,
    (m, k, mid, d) => k + mid + d.replace(/[\s,.-]/g, '').replace(/^\+?91(?=\d{10}$)/, ''));
  // "one and a half days", "2 and a half years", Hindi "dedh" (1.5) and "dhai" (2.5) before a unit.
  t = t.replace(/\b(\d+)\s+and\s+a\s+half\b/gi, (m, n) => `${n}.5`);
  t = t.replace(/\b(dedh|dhai|adhai|dhaai|dhed)\s+(?=[a-z])/gi, (m, w) => (/^(?:dedh|dhed)$/i.test(w) ? '1.5 ' : '2.5 '));
  t = t.replace(IN_NUMBER_RE, (m, w, unit) => `${IN_NUMBERS[w.toLowerCase()]} ${unit}`);
  t = t.replace(SPACED_PATTERN_RE, '$1-$2-$3');
  for (const [re, code] of PHONETIC_CODES) t = t.replace(re, code);
  t = t.replace(LETTER_CODE_RE, (m, a, b, c = '') => {
    if (LETTER_CODES.has((a + b + c).toLowerCase())) return (a + b + c).toUpperCase();
    return c && LETTER_CODES.has((a + b).toLowerCase()) ? `${(a + b).toUpperCase()} ${c}` : m;
  });
  t = t.replace(/\bfor\s+an?\s+(week|month|day)\b/gi, 'for 1 $1');
  t = t.replace(FOLLOW_A_RE, '$1 1 $2');
  t = t.replace(FOLLOW_NEXT_RE, '$1 in 1 $2');
  t = t.replace(/\bafter\s+an?\s+(week|month)\b/gi, 'after 1 $1');
  t = t.replace(BARE_LATER_RE, '1 $1 $2');
  t = t.replace(/(\d)(mg|mcg|ml|iu|gm|g)\b/gi, '$1 $2');
  return t.replace(/\s+/g, ' ').trim();
}

// ---------- medicine attributes ----------
const FREQ_RULES = [
  { re: /\b(?:after every (?:episode|loose (?:motion|stool)|vomit(?:ing)?|stool)|har (?:baar|dast|ulti) ke baad)\b/i, out: { frequency: 'after every episode', asNeeded: true } },
  { re: /\b(?:once (?:a|per) week|once in an? week|once weekly|weekly|(?:one|1) time (?:a|per|in an?) week|hafte mein ek baar|hafte mein 1 baar|1 hafte mein 1 baar|vaaraniki okasari)\b/i, out: { frequency: 'once weekly' } },
  { re: /\b(?:sos|s\.o\.s|esaoes|esoes|prn|as needed|as required|when needed|if needed|when required|if required|whenever needed|zaroorat (?:ho )?(?:to|par)|zarurat (?:ho )?(?:to|par)|avasaram (?:aite|ayite)|avasaramaite|(?:when|if) (?:there is |he has |she has |having )?(?:fever|pain|headache)|(?:bukhar|bukhaar|dard|jwaram|noppi) (?:ho to|ho tab|aaye to|aane par|vaste|unte|vasthe))\b/i, out: { asNeeded: true } },
  // A bare "3 times" ("after food 3 times for 2 weeks") is a day's count, never "3 times a week".
  { re: /\b(?:qid|q\.i\.d|qds|four times(?: a| per)? day|four times daily|4 times(?: a| per)? day|4 times daily|4 (?:baar|bar|sarlu|sarle|sarla)|every 6 hours|6 hourly|q6h|4 times(?! (?:a|per|in an?|every) (?:weeks?|months?)\b))\b/i, out: { frequency: 'four times daily' } },
  { re: /\b(?:every 8 hours|8 hourly|q8h|tds|t\.d\.s|tid|t\.i\.d|thrice(?: a day| daily)?|three times(?: a| per)? day|three times daily|3 times(?: a| per)? day|3 times daily|3 (?:baar|bar|sarlu|sarle|sarla)|subah[\s,-]+(?:(?:aur|and)\s+)?dopahar[\s,-]+(?:(?:aur|and)\s+)?(?:shaam|sham|raat)|morning,? afternoon,? (?:and )?(?:night|evening)|udayam[\s,-]+madhyahnam[\s,-]+(?:mariyu\s+)?(?:raatri|ratri|sayantram)|3 times(?! (?:a|per|in an?|every) (?:weeks?|months?)\b))\b/i, out: { frequency: 'three times daily' } },
  { re: /\b(?:every 12 hours|12 hourly|q12h|bd|b\.d|bid|b\.i\.d|twice(?: a day| daily)?|two times(?: a| per)? day|2 times(?: a| per)? day|2 times daily|2 (?:baar|bar|sarlu|sarle|sarla)|morning and (?:night|evening)|subah[\s,-]+(?:(?:aur|and|or)\s+)?(?:shaam|sham|raat)|(?:udayam|podduna)[\s,-]+(?:(?:mariyu|and)\s+)?(?:sayantram|saayantram|raatri|ratri)|2 times(?! (?:a|per|in an?|every) (?:weeks?|months?)\b))\b/i, out: { frequency: 'twice daily' } },
  { re: /\b(?:hs|h\.s|at bed ?time|bed ?time|at night|raat ko|raatri|rathri|rathiri|ratri|ratri ki|raatriki|once at night)\b/i, out: { frequency: 'at bedtime' } },
  { re: /\b(?:every 24 hours|24 hourly|q24h|od|o\.d|once(?: a| per)? day|once daily|daily once|(?:one|1) time(?: a| per)? day|1 (?:baar|bar|sarlu)|roju okasari|okasari|once|daily)\b/i, out: { frequency: 'once daily' } },
  { re: /\b(?:stat|immediately)\b/i, out: { frequency: 'once (stat)' } },
];

const INSTR_RULES = [
  { re: /\b(?:after food|after meals?|after eating|after breakfast|after lunch|after dinner|p\.?c|khane ke baad|khana khane ke baad|bhojanam tarvata|bhojanam taruvata|tinna tarvata|annam tinna tarvata)\b/i, text: 'after food' },
  { re: /\b(?:before food|before meals?|before breakfast|empty stomach|a\.?c|khane se pehle|khali pet|bhojanam mundu|tinadaniki mundu|parakadupuna)\b/i, text: 'before food' },
  { re: /\b(?:after every (?:episode|loose (?:motion|stool)|vomit(?:ing)?|stool)|har (?:baar|dast|ulti) ke baad)\b/i, text: 'after every episode' },
  { re: /\b(?:in the morning|every morning|morning|subah|subha|udayam|podduna|poddunne)\b/i, text: 'in the morning' },
  { re: /\b(?:in the evening|every evening|evening|shaam|sham|sayantram|saayantram)\b/i, text: 'in the evening' },
  // "… for 5 days, then taper": the taper is part of the order (a steroid stopped at once can harm).
  { re: /\b(?:then taper(?:ed)?(?: off)?|and taper(?: off)?|taper(?:ing)? (?:off|down|the dose)|then (?:reduce|decrease) (?:gradually|slowly)|gradually (?:reduce|taper))\b/i, text: 'then taper as advised' },
  // How it is given, when it is not swallowed: printed with the medicine, so "Pantoprazole 40 mg IV" is never
  // read as a tablet, and eye drops or a gel are never asked for a strength in mg.
  { re: /\b(?:inj|injection|injectable)\b/i, text: 'injection' },
  { re: /\b(?:iv|i\.v|intravenous(?:ly)?)\b/i, text: 'IV' },
  { re: /\b(?:i\.m|intramuscular(?:ly)?)\b|(?<=\b(?:inj|injection)\b.*)\bim\b/i, text: 'IM' },
  { re: /\beye ?drops?\b/i, text: 'eye drops' },
  { re: /\bear ?drops?\b/i, text: 'ear drops' },
  { re: /\b(?:nasal (?:drops?|spray)|nose drops?)\b/i, text: 'in the nose' },
  // Only where drops or a spray go ("1 drop in each eye"), never a complaint's place ("Cetirizine … itching in
  // the eyes", "Amoxicillin … infection in the ear" stay tablets): see LOCAL_FORM_RE.
  { re: /\bin (?:the |both |each )?eyes?\b/i, text: 'eye drops', local: true },
  { re: /\bin (?:the |both |each )?ears?\b/i, text: 'ear drops', local: true },
  { re: /\bin (?:the |both |each )?(?:nose|nostrils?)\b/i, text: 'in the nose', local: true },
  { re: /\b(?:gel|ointment|oint|cream|lotion|apply (?:locally|on the (?:skin|affected (?:area|part)))|local application)\b/i, text: 'apply locally' },
  { re: /\b(?:inhaler|inhalation|rotacaps?)\b/i, text: 'inhaler' },
  { re: /\b(?:nebuli[sz]ation|nebuli[sz]e)\b/i, text: 'nebulisation' },
  { re: /\b(?:sublingual(?:ly)?|under the tongue)\b/i, text: 'under the tongue' },
];
// A dose per kg ("15 mg/kg", "10 mg per kilo"): never a strength of 15 mg. The doctor is asked for the dose in mg.
const PER_KG_RE = /(\d+(?:\.\d+)?)\s*(?:mg|milligrams?)\s*(?:\/|per|a)\s*(?:kg|kgs|kilo|kilos|kilograms?)\b(?:\s*(?:\/|per|a)\s*day)?/i;
// One time of day said and no frequency ("Pan 40 before breakfast", "Telma 40 morning"): once a day.
const ONCE_A_DAY_TIME_RE = /\b(?:in the morning|every morning|morning|subah|udayam|podduna|in the evening|every evening|evening|before breakfast|after breakfast|before lunch|after lunch|before dinner|after dinner)\b/i;
// The times of day a medicine is taken at. Two or more ("after breakfast and after dinner", "subah dopahar") are
// never once a day: the doctor is asked how often, as before.
const DOSE_TIMES = [
  /\b(?:morning|subah|subha|udayam|podduna|poddunne|breakfast)\b/i,
  /\b(?:afternoon|noon|dopahar|madhyahnam|lunch)\b/i,
  /\b(?:evening|shaam|sham|sayantram|saayantram)\b/i,
  /\b(?:night|raat|raatri|ratri|rathri|dinner|supper)\b/i,
];
// Drops or a spray, for "in the eye/ear/nose" to be where the medicine goes; a tablet, capsule or syrup never is.
const LOCAL_FORM_RE = /\b(?:drops?|instil+|spray|sprays|ointment|oint)\b/i;
const ORAL_FORM_RE = /\b(?:tab|tabs|tablets?|cap|caps|capsules?|syrup|syp|suspension|orally|by mouth)\b/i;

// "Dolo 650 din mein 3 baar" (Hindi "3 times a day") and "Dolo 650 roju 3 sarlu / roju okasari" (Telugu
// "daily"): the day word belongs to the frequency, so the number before it is the strength, never a duration.
const NOT_PER_DAY = `(?!(?<=\\b(?:din|dino|dinon|days?))\\s+(?:mein|me|main|mai|mei)\\s+\\d+\\s*(?:${COUNT_UNITS})\\b)(?!(?<=\\broju)\\s+(?:\\d+\\s*(?:${COUNT_UNITS})|okk?a\\s*sari)\\b)`;
// "not on an empty stomach", "khali pet nahi / mat lena", "parakadupuna vaddu": the opposite of "before food".
// Read as "after food" and taken out first, so the "empty stomach" rule never turns it into "before food".
const NOT_EMPTY_STOMACH_RE = /\b(?:not|never|don'?t|dont|avoid)\s+(?:(?:be|to|take|taken|taking|give|given|have|it|this|on|in|with|an?)\s+){0,5}(?:empty stomach|khali pet)\b|\b(?:empty stomach|khali pet|parakadupuna|khane se pehle)\s+(?:(?:par|pe|mein|me|lo)\s+)?(?:nahi|nahin|nai|mat|kaadu|kadu|vaddu|na\s+(?:lein|len|lena|le|dein|den|dena)|veyyakandi|veyakandi|teesukokandi|tisukokandi)\b/gi;
const DURATION_RE = new RegExp(`(?:\\b(?:for|x|into|till|upto|up to)\\s*)?(\\d+(?:\\.\\d+)?)\\s*(${TIME_UNITS})\\b${NOT_PER_DAY}`, 'i');
const DURATION_RE_G = new RegExp(DURATION_RE.source, 'gi');
const COUNT_RE_G = new RegExp(`\\d+\\s*(?:${COUNT_UNITS})\\b`, 'gi');
const ONGOING_RE = /\b(?:continue|continued|continuing|jaari|jari|ongoing|long[\s-]?term|life ?long|till next visit|until (?:next )?review|till review|regularly)\b/i;
const STRENGTH_RE = /(?<![\w.])(\d+(?:\.\d+)?)\s*(mg|milligrams?|mcg|micrograms?|µg|gm|grams?|g|ml|millilit(?:re|er)s?|iu|units?|puffs?|drops?)?(?![\w.])/gi;
const FREQ_BY_COUNT = { 1: 'once daily', 2: 'twice daily', 3: 'three times daily', 4: 'four times daily' };

// Dosing patterns: 1-0-1, 1-1-1-1, and halves (1/2-0-1/2, ½-0-½). Anything else that looks like a
// pattern (1/3-0-1/3) is not understood, so the frequency is left empty and Save stays blocked.
const DOSE_TOKEN = '1½|1\\/2|1\\/4|½|¼|[0-4]';
const DOSING_PATTERN_RE = new RegExp(`^(${DOSE_TOKEN})\\s*-\\s*(${DOSE_TOKEN})\\s*-\\s*(${DOSE_TOKEN})(?:\\s*-\\s*(${DOSE_TOKEN}))?$`);
const ANY_PATTERN_RE = /(?<![\w./½¼-])[\d½¼][\d½¼/.]*(?:\s*-\s*[\d½¼][\d½¼/.]*){2,}(?![\w./½¼-])/g;
const DOSE_VALUES = { '1½': 1.5, '1/2': 0.5, '½': 0.5, '1/4': 0.25, '¼': 0.25 };

// A spoken self-correction only counts when the marker sits directly BETWEEN two values of the same
// slot: "for 3 days, no, make it 5 days", "3 din nahi, 5 din", "three times daily, no, twice daily".
// "for 3 days, no alcohol for 7 days" is advice, not a correction, so the first value stays.
const CORRECTION_GAP_RE = /^[\s,.;:-]*(?:(?:no|nahi|nahin|nai|na|kaadu|kadu|(?:i'?m\s+)?sorry|i mean|matlab|actually|correction|rather|make it|make that|change(?: it| that)? to|scratch that)\b[\s,.;:-]*)+(?:for\s+)?$/i;
const STRENGTH_TOKEN_RE = /\d+(?:\.\d+)?\s*(?:(?:mg|mcg|ml|gm|g|iu|units?)\b)?/gi;
const SLOT_RES = [DURATION_RE, ...FREQ_RULES.map((r) => r.re), ...INSTR_RULES.map((r) => r.re)];

// Upper limits ("maximum 4 times a day", "not more than 3 tablets a day", "4 baar se zyada nahi")
// are an instruction, never the frequency.
const CAP_PREFIX = 'max(?:imum)?(?:\\s+of)?|maiksimam|not more than|no more than|up ?to|at most|zyada se zyada|jyada se jyada|adhik se adhik';
const PER_DAY = '(?:\\s*(?:a|per|in a|in 1|every)\\s*day|\\s*daily|\\s+din mein|\\s+rojuku)';
const CAP_RE = new RegExp(`\\b(?:${CAP_PREFIX})\\s+(\\d+)\\s*(${COUNT_UNITS}|${TABLET_UNITS})(${PER_DAY})?\\b`, 'gi');
const CAP_AFTER_RE = new RegExp(`\\b(\\d+)\\s*(${COUNT_UNITS}|${TABLET_UNITS})\\s+(?:se\\s+(?:zyada|jyada|adhik)\\s+(?:nahi|nahin|na|mat)|(?:kante|kanna)\\s+ekkuva\\s+(?:vaddu|kaadu|kakudadu|veyakandi|veskokandi|teesukokandi|ivvakandi))\\b`, 'gi');

// Tablets per dose: "2 tablets", "do goli" (normalised to "2 goli"), "half tablet", "aadhi goli".
const HALF_WORDS = 'half|haph|haf|½|1\\/2|adhi|aadhi|aadha|adha|aadhaa|sagam|ara';
const QUARTER_WORDS = 'quarter|¼|1\\/4|paav|pav';
const ONE_HALF_WORDS = '1 and a half|1 and half|1½|1\\.5|dedh|derh';
// "2 goli din mein 3 baar": "din mein" belongs to the frequency, so a count after it is per dose.
const TABLET_COUNT_RE = new RegExp(`(?<![\\w./½¼-])(${ONE_HALF_WORDS}|${HALF_WORDS}|${QUARTER_WORDS}|\\d+)\\s*(?:an?\\s+)?(${TABLET_UNITS})\\b(${PER_DAY}(?!\\s*\\d+\\s*(?:${COUNT_UNITS})\\b))?`, 'gi');

function tabletAmount(word) {
  const w = word.toLowerCase();
  if (new RegExp(`^(?:${ONE_HALF_WORDS})$`).test(w)) return 1.5;
  if (new RegExp(`^(?:${HALF_WORDS})$`).test(w)) return 0.5;
  if (new RegExp(`^(?:${QUARTER_WORDS})$`).test(w)) return 0.25;
  return Number(w);
}

function amountText(v, capsule = false) {
  const unit = capsule ? 'capsule' : 'tablet';
  if (v === 0.25) return `quarter ${unit}`;
  if (v === 0.5) return `half ${unit}`;
  if (v === 1.5) return `one and a half ${unit}s`;
  return `${v} ${unit}${v === 1 ? '' : 's'}`;
}

function blank(s, start, end) {
  return s.slice(0, start) + ' '.repeat(Math.max(0, end - start)) + s.slice(end);
}

function spans(re, work) {
  return [...work.matchAll(new RegExp(re.source, 'gi'))].map((m) => ({ m, start: m.index, end: m.index + m[0].length }));
}

// The value spoken after the last "value MARKER value" pair, or null when nothing was corrected.
// Other slots' values may sit in the gap ("three times daily for 5 days, no, twice daily"), but any
// other word (alcohol, driving, sun...) means the second value is advice, not a correction.
function correctedValue(hits, work, otherSlots = SLOT_RES) {
  let winner = null;
  for (let i = 1; i < hits.length; i++) {
    let gap = work.slice(hits[i - 1].end, Math.max(hits[i - 1].end, hits[i].start));
    for (const re of otherSlots) gap = gap.replace(new RegExp(re.source, 'gi'), ' ');
    gap = gap.replace(STRENGTH_TOKEN_RE, ' ');
    if (CORRECTION_GAP_RE.test(gap)) winner = { ...hits[i], replaced: hits[i - 1] };
  }
  return winner;
}

function frequencyHits(work) {
  const hits = FREQ_RULES.flatMap((rule) => spans(rule.re, work).map((h) => ({ ...h, rule })));
  // Ignore a match inside a longer one ("daily" inside "twice daily").
  const kept = hits.filter((h) => !hits.some((o) => o !== h && o.start <= h.start && o.end >= h.end && o.end - o.start > h.end - h.start));
  return kept.sort((a, b) => a.start - b.start);
}

function describePattern(doses) {
  const given = doses.filter((d) => d > 0);
  if (!given.length) return { frequency: '', perDose: null, instruction: '' };
  const frequency = FREQ_BY_COUNT[given.length] || '';
  if (given.every((d) => d === given[0])) {
    return { frequency, perDose: given[0], instruction: given[0] === 1 ? '' : `${amountText(given[0])} per dose` };
  }
  const slots = doses.length === 4 ? ['morning', 'afternoon', 'evening', 'night'] : ['morning', 'afternoon', 'night'];
  return { frequency, perDose: null, instruction: doses.map((d, i) => (d > 0 ? `${amountText(d)} ${slots[i]}` : '')).filter(Boolean).join(' + ') };
}

function addInstruction(med, text) {
  if (!text) return;
  const parts = med.instructions ? med.instructions.split(', ') : [];
  if (!parts.includes(text)) parts.push(text);
  med.instructions = parts.join(', ');
}

// Speech recognition writes "six fifty" as "6:50", "6.50" or "6 50". Read as a dose that would be
// 6 mg or 6.5 mg, so it is left empty instead and Save stays blocked until the doctor says it again.
const AMBIGUOUS_DOSE_RE = /(?<![\w.:])(?:\d{1,2}:\d{2}|[1-9]\d?\.\d0|[1-9]\s+[1-9]0(?=\s*(?:mg|mcg|ml|gm|g|iu)\b))(?![\w.:])\s*(mg|mcg|ml|gm|g|iu)?\b/gi;

function pickStrength(text) {
  // "every 6 hours", "6 hourly", "q6h" are how often, never a strength of 6.
  const cleaned = text.replace(DURATION_RE_G, ' ').replace(COUNT_RE_G, ' ').replace(/\b(?:every|q)\s*\d+\s*(?:hours?|hrs?|h)\b|\b\d+\s*hourly\b/gi, ' ');
  const hits = [];
  let rest = cleaned;
  for (const m of cleaned.matchAll(new RegExp(AMBIGUOUS_DOSE_RE.source, 'gi'))) {
    hits.push({ start: m.index, end: m.index + m[0].length, value: null, unit: m[1] ? normalizeUnit(m[1]) : '' });
    rest = blank(rest, m.index, m.index + m[0].length);
  }
  for (const m of rest.matchAll(new RegExp(STRENGTH_RE.source, 'gi'))) {
    hits.push({ start: m.index, end: m.index + m[0].length, value: Number(m[1]), unit: m[2] ? normalizeUnit(m[2]) : '' });
  }
  if (!hits.length) return { value: null, unit: '' };
  hits.sort((a, b) => a.start - b.start);
  const chosen = correctedValue(hits, cleaned, SLOT_RES.slice(1)) || hits[0];
  const unit = chosen.unit || hits.find((c) => c.unit)?.unit || '';
  return { value: chosen.value, unit };
}

const titleCase = (s) => String(s || '').toLowerCase().replace(/(^|[\s'-])([a-z])/g, (m, p, c) => p + c.toUpperCase());

// The drug name for a mention. A misheard name matched to the formulary keeps what was heard
// ("citrizine" -> Cetirizine, heardAs "citrizine"); a formulary name or brand said exactly gets no heardAs.
// A drug that is not in the formulary keeps its spoken name and is flagged unlisted, so the doctor confirms it.
function drugFields(entry, spoken) {
  const said = String(spoken || '').trim();
  if (!entry) return said ? { drug: titleCase(said), unlisted: true, heardAs: said } : { drug: '' };
  const exact = !said || [entry.name.toLowerCase(), ...entry.aliases].includes(said.toLowerCase());
  return exact ? { drug: entry.name } : { drug: entry.name, heardAs: said };
}

export function parseMedication(entry, spoken, segment) {
  let work = ` ${segment} `;
  const med = {
    ...drugFields(entry, spoken),
    spoken: String(spoken || '').trim(),
    strength: null, unit: '', unitAssumed: false,
    frequency: '', asNeeded: false,
    durationDays: null, ongoing: false,
    instructions: '',
  };
  let unclear = false; // a dose pattern or tablet count that cannot be read safely

  // Dosing patterns (1-0-1, 1/2-0-1/2). A later one only wins after a correction ("1-0-1, no, 1-1-1").
  const patterns = [];
  for (const m of work.matchAll(ANY_PATTERN_RE)) {
    const p = m[0].replace(/\s+/g, '').match(DOSING_PATTERN_RE);
    if (!p) unclear = true;
    else patterns.push({ start: m.index, end: m.index + m[0].length, doses: p.slice(1).filter((x) => x != null).map((x) => DOSE_VALUES[x] ?? Number(x)) });
  }
  const fixedPattern = correctedValue(patterns, work);
  const chosenPattern = fixedPattern || patterns[0];
  if (!fixedPattern && patterns.some((p) => p.doses.join() !== chosenPattern.doses.join())) unclear = true;
  let pattern = null;
  if (chosenPattern) {
    pattern = describePattern(chosenPattern.doses);
    if (!pattern.frequency) unclear = true; // "0-0-0"
    med.frequency = pattern.frequency;
    addInstruction(med, pattern.instruction);
  }
  for (const m of work.matchAll(ANY_PATTERN_RE)) work = blank(work, m.index, m.index + m[0].length);

  // Caps ("maximum 4 times a day") before anything reads "4 times a day" as the frequency.
  const capNote = (n, unit, daily) => {
    if (!new RegExp(`^(?:${TABLET_UNITS})$`, 'i').test(unit)) return `max ${n} times a day`;
    const amount = amountText(Number(n), /^cap/i.test(unit));
    return daily ? `max ${amount} a day` : `max ${amount}`; // a bare "up to 2 tablets" stays as said
  };
  work = work.replace(new RegExp(CAP_RE.source, 'gi'), (all, n, unit, perDay) => {
    addInstruction(med, capNote(n, unit, !!perDay));
    return ' '.repeat(all.length);
  });
  work = work.replace(new RegExp(CAP_AFTER_RE.source, 'gi'), (all, n, unit, at, whole) => {
    addInstruction(med, capNote(n, unit, /(?:din mein|rojuku|a day|daily)\s*$/i.test(whole.slice(0, at))));
    return ' '.repeat(all.length);
  });

  // "15 mg/kg": a dose per kg, kept as said for the doctor to work out; never a strength of 15 mg.
  const perKg = work.match(PER_KG_RE);
  if (perKg) {
    addInstruction(med, `${perKg[1]} mg/kg per dose`);
    work = blank(work, perKg.index, perKg.index + perKg[0].length);
  }

  // Tablets per dose. Numbers above 4 stay as they are ("Dolo 650 tab" is a strength).
  const counts = [];
  let dayFreq = '';
  for (const m of work.matchAll(new RegExp(TABLET_COUNT_RE.source, 'gi'))) {
    const v = tabletAmount(m[1]);
    if (!(v >= 0.25 && v <= 4)) continue;
    const capsule = /^cap/i.test(m[2]);
    work = blank(work, m.index, m.index + m[0].length - (m[3] && v <= 1 ? m[3].length : 0));
    if (m[3] && v > 1) addInstruction(med, `${amountText(v, capsule)} a day`); // "2 tablets a day": total, not per dose
    else {
      if (m[3] && !/daily/i.test(m[3])) dayFreq = 'once daily'; // "1 tablet a day"
      counts.push({ start: m.index, end: m.index + m[0].length, v, capsule });
    }
  }
  const fixedCount = correctedValue(counts, work);
  const count = fixedCount || counts[0];
  if (!fixedCount && counts.some((c) => c.v !== count.v)) unclear = true; // "2 tablets ... 1 tablet"
  else if (count) {
    // A count that disagrees with the pattern ("2 tablets 1-0-1") cannot be read safely.
    if (pattern && pattern.perDose !== count.v) unclear = true;
    if (!(pattern && pattern.perDose === count.v)) addInstruction(med, `${amountText(count.v, count.capsule)} per dose`);
  }

  for (const rule of FREQ_RULES) {
    if (!rule.re.test(work)) continue;
    if (rule.out.asNeeded) med.asNeeded = true;
    if (rule.out.frequency && !med.frequency) med.frequency = rule.out.frequency;
  }
  if (!pattern) {
    // "three times daily for 5 days, no, twice daily": the corrected frequency wins.
    const hits = frequencyHits(work);
    const fixed = correctedValue(hits, work, [DURATION_RE, ...INSTR_RULES.map((r) => r.re)]);
    if (fixed) {
      if (fixed.rule.out.frequency) med.frequency = fixed.rule.out.frequency;
      else if (fixed.replaced.rule.out.frequency) med.frequency = ''; // "TDS, no, SOS"
      if (fixed.rule.out.asNeeded) med.asNeeded = true;
      else if (fixed.replaced.rule.out.asNeeded) med.asNeeded = hits.some((h) => h !== fixed.replaced && h.rule.out.asNeeded);
    }
    if (!med.frequency && dayFreq) med.frequency = dayFreq;
  }

  const durations = spans(DURATION_RE, work);
  const d = (correctedValue(durations, work, SLOT_RES.slice(1)) || durations[0])?.m;
  if (d) med.durationDays = Math.round(Number(d[1]) * unitToDays(d[2]));
  // An explicit duration wins over "continue": "continue for 30 days" is 30 days.
  if (ONGOING_RE.test(work) && med.durationDays == null) med.ongoing = true;
  work = work.replace(NOT_EMPTY_STOMACH_RE, (all) => {
    addInstruction(med, 'after food');
    return ' '.repeat(all.length);
  });
  const local = LOCAL_FORM_RE.test(segment) && !ORAL_FORM_RE.test(segment);
  for (const rule of INSTR_RULES) if (rule.re.test(work) && (!rule.local || local)) addInstruction(med, rule.text);
  if (med.instructions.includes('after every episode')) med.instructions = med.frequency === 'after every episode' ? '' : 'after every episode';
  // "Pan D 1 daily", "Pan D 2 times a day": a bare 1-4 before "daily"/"times" is how many, not a strength,
  // unless it is one of the medicine's real strengths ("Glimepiride 1 daily" stays 1 mg).
  if (entry && Array.isArray(entry.strengths)) {
    // Only right after a word ("Pan D 1 daily"): in "Amoxicillin 500 3 times a day" the 500 is the strength.
    work = work.replace(/^(\s*)([1-4])(\s+(?:daily|a day|per day|times?|baar)\b)/i, (all, pre, n, post) => (entry.strengths.includes(Number(n)) ? all : pre + ' '.repeat(n.length) + post));
  }
  const s = pickStrength(work);
  med.strength = s.value;
  med.unit = s.unit;
  // "2 puffs" already says inhaler.
  if (med.unit === 'puffs') med.instructions = med.instructions.split(', ').filter((x) => x !== 'inhaler').join(', ');
  if (med.asNeeded && !med.frequency) med.frequency = 'as needed (SOS)';
  // A named medicine with one time of day and no frequency is once a day ("Pan 40 before breakfast"). Not for
  // details said on their own on the review screen ("in the morning" there only sets the instruction).
  if (!med.frequency && !med.asNeeded && String(spoken || '').trim() && ONCE_A_DAY_TIME_RE.test(` ${segment} `)
    && DOSE_TIMES.filter((re) => re.test(segment)).length === 1) med.frequency = 'once daily';
  if (unclear) {
    med.frequency = '';
    med.asNeeded = false;
  }
  return med;
}

// ---------- fuzzy drug names ----------
// Speech recognition often misspells drug names ("citrizine", "amoxicilin", "paracitamol").
// A word matches a formulary name when its consonant skeleton is the same, or it is within a small
// edit distance (1 for short names, 2 for long ones). Short words never match, to avoid false hits.
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

// Real drugs (known-drugs.js) are never "corrected" into a different formulary drug: lorazepam is not
// Clonazepam, esomeprazole is not Omeprazole. Fuzzy matching is only for misheard words that are not drugs.
const FORMULARY_NAMES = new Map();
for (const entry of FORMULARY) {
  for (const a of [entry.name.toLowerCase(), ...entry.aliases]) if (!FORMULARY_NAMES.has(a)) FORMULARY_NAMES.set(a, entry);
}
const OTHER_DRUGS = [...KNOWN_DRUGS].filter((d) => !FORMULARY_NAMES.has(d));
const OTHER_DRUG_WORDS = new Set(OTHER_DRUGS.filter((d) => /^[a-z]+$/.test(d)));
const OTHER_DRUG_PHRASES = OTHER_DRUGS.filter((d) => /\s/.test(d)).sort((a, b) => b.length - a.length);

// The drug a word names exactly (a formulary entry, or a real drug outside the formulary), else null.
function drugIdentity(word) {
  const entry = FORMULARY_NAMES.get(word);
  if (entry) return entry.name;
  return OTHER_DRUG_WORDS.has(word) ? word : null;
}

export function closeDrugName(word, name) {
  const w = String(word || '').toLowerCase();
  const n = String(name || '').toLowerCase();
  if (w.length < 5 || n.length < 5 || !/^[a-z]+$/.test(w) || !/^[a-z]+$/.test(n)) return false;
  if (w === n) return true;
  // Two different real drugs are never close, however alike they sound.
  const a = drugIdentity(w);
  const b = drugIdentity(n);
  if (a && b && a !== b) return false;
  const sw = skeleton(w);
  if (sw.length >= 4 && sw === skeleton(n)) return true;
  return editDistance(w, n) <= (n.length >= 8 ? 2 : 1);
}
const FUZZY_NAMES = FORMULARY.flatMap((entry) => [entry.name.toLowerCase(), ...entry.aliases].filter((a) => /^[a-z]+$/.test(a) && a.length >= 5).map((alias) => ({ alias, entry })));

/**
 * A real drug that is not in the formulary: said exactly ("lorazepam"), or with a one-letter slip
 * ("lorazapam") when that is nearer to it than to any formulary name. Returns the drug's name, or null.
 */
export function knownUnlistedDrug(word) {
  const w = String(word || '').toLowerCase();
  if (!/^[a-z]+$/.test(w) || FORMULARY_NAMES.has(w)) return null;
  if (OTHER_DRUG_WORDS.has(w)) return w;
  if (w.length < 7) return null;
  let near = null;
  for (const d of OTHER_DRUG_WORDS) if (editDistance(w, d) === 1) { near = d; break; }
  if (!near) return null;
  const sw = skeleton(w);
  const formularyAsNear = FUZZY_NAMES.some(({ alias }) => editDistance(w, alias) <= 1 || (sw.length >= 4 && sw === skeleton(alias)));
  return formularyAsNear ? null : near;
}

export function fuzzyFormulary(word) {
  if (knownUnlistedDrug(word)) return null;
  const hit = FUZZY_NAMES.find(({ alias }) => closeDrugName(word, alias));
  return hit ? hit.entry : null;
}

// ---------- finding medicines in the transcript ----------
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ALIAS_RES = FORMULARY
  .flatMap((entry) => [entry.name.toLowerCase(), ...entry.aliases].map((alias) => ({ alias, entry })))
  .sort((a, b) => b.alias.length - a.alias.length)
  .map(({ alias, entry }) => ({ re: new RegExp(`(?<![\\w-])${escapeRe(alias)}(?![\\w-])`, 'gi'), entry }));

const NON_DRUG_WORDS = new Set([
  'take', 'give', 'tab', 'tabs', 'tablet', 'tablets', 'cap', 'caps', 'capsule', 'capsules', 'syrup', 'syp', 'inj',
  'injection', 'prescribe', 'start', 'add', 'dose', 'then', 'also', 'daily', 'once', 'twice', 'with', 'review',
  'after', 'before', 'every', 'plus', 'change', 'make', 'continue', 'patient', 'sugar', 'level', 'levels',
  'fasting', 'random', 'weight', 'temperature', 'temp', 'pulse', 'blood', 'pressure', 'glucose', 'about', 'around',
  // Self-correction and filler words said right before a new dose: "250 mg, I mean 500 mg", "500 kaadu 650 mg".
  'mean', 'sorry', 'kaadu', 'kadu', 'nahi', 'nahin', 'actually', 'correction', 'rather', 'matlab', 'scratch', 'instead',
  'wait', 'okay', 'please', 'that', 'this', 'than', 'only', 'each', 'total', 'maximum', 'upto', 'from',
  'roju', 'rojuku', 'subah', 'morning', 'night', 'evening', 'raatri',
  // Advice words that sound like drug names: "monitor BP at home" is not Montelukast.
  'monitor', 'physiotherapy', 'exercise', 'exercises', 'gargles', 'fomentation', 'sponging',
]);
const UNKNOWN_DRUG_RE = /(?<![\w-])([a-z][a-z-]{3,})\s+(\d+(?:\.\d+)?)\s*(mg|mcg|gm|g|ml|iu)\b/gi;
const OTHER_DRUG_PHRASE_RE = OTHER_DRUG_PHRASES.length
  ? new RegExp(`(?<![\\w-])(?:${OTHER_DRUG_PHRASES.map(escapeRe).join('|')})(?![\\w-])`, 'gi')
  : null;
const DOSE_WITH_UNIT_RE = /(?<![\w.])\d+(?:\.\d+)?\s*(?:mg|mcg|gm|g|ml|iu|units?)\b/i;

// A drug outside the formulary said without a dose is only taken as a prescription when a dose, timing
// or duration follows in the same clause ("lorazepam at bedtime for 7 days"), never from history or
// allergies ("allergic to penicillin", "on thyroxine since 5 years").
function prescribedAfter(text, end) {
  const tail = text.slice(end).split(CLAUSE_SPLIT)[0].slice(0, 80);
  return DOSE_WITH_UNIT_RE.test(tail) || DOSING_PATTERN_RE.test(tail) || DURATION_RE.test(tail) || FREQ_RULES.some((r) => r.re.test(tail));
}

export function findMedicationMentions(text) {
  const found = [];
  for (const { re, entry } of ALIAS_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) found.push({ index: m.index, end: m.index + m[0].length, entry, spoken: m[0] });
  }
  // Two-word drugs outside the formulary ("folic acid 5 mg"), kept whole instead of as "Acid".
  if (OTHER_DRUG_PHRASE_RE) {
    OTHER_DRUG_PHRASE_RE.lastIndex = 0;
    let p;
    while ((p = OTHER_DRUG_PHRASE_RE.exec(text))) {
      const end = p.index + p[0].length;
      if (prescribedAfter(text, end)) found.push({ index: p.index, end, entry: null, spoken: p[0] });
    }
  }
  // Any word followed by a dose: a formulary drug (possibly misheard), else an unlisted drug under its spoken name.
  UNKNOWN_DRUG_RE.lastIndex = 0;
  let u;
  while ((u = UNKNOWN_DRUG_RE.exec(text))) {
    const word = u[1].toLowerCase();
    if (NON_DRUG_WORDS.has(word)) continue;
    found.push({ index: u.index, end: u.index + u[1].length, entry: fuzzyFormulary(word), spoken: u[1] });
  }
  // Without a dose: misspelled formulary names ("add citrizine at night"), and real drugs outside the
  // formulary when a timing or duration follows ("lorazepam at bedtime for 7 days").
  const WORD_RE = /(?<![\w-])([a-z]{5,})(?![\w-])/gi;
  let w;
  while ((w = WORD_RE.exec(text))) {
    if (NON_DRUG_WORDS.has(w[1].toLowerCase()) || found.some((f) => w.index >= f.index && w.index < f.end)) continue;
    const end = w.index + w[1].length;
    const entry = fuzzyFormulary(w[1]);
    if (entry) found.push({ index: w.index, end, entry, spoken: w[1] });
    else if (knownUnlistedDrug(w[1]) && prescribedAfter(text, end)) found.push({ index: w.index, end, entry: null, spoken: w[1] });
  }
  found.sort((a, b) => a.index - b.index || b.end - a.end);
  const result = [];
  for (const f of found) {
    const last = result[result.length - 1];
    if (last && f.index < last.end) continue; // overlapping mention: keep the longer, earlier one
    result.push(f);
  }
  return result;
}

const MED_ATTR_TEST = /\d|\b(?:sos|prn|od|bd|bid|tds|tid|qid|hs|once|twice|thrice|daily|weekly|times|baar|sarlu|days?|weeks?|din|hafte|rojulu|after food|before food|khane|bhojanam|continue|jaari|jari|ongoing|no|nahi|nahin|kaadu|sorry|make it|stat|tablet|tab|cap|syrup|mg|ml|morning|night|episode|empty stomach|khali pet|parakadupuna|cheyyandi|karein|lena|lein)\b/i;
// A full stop ends a clause, except after a title such as "Mr." or "Dr.".
const CLAUSE_SPLIT = /[;,]|(?<!\b(?:mr|mrs|ms|dr|smt|shri|sri))\.\s+(?=[A-Za-z])/i;

// "no alcohol for 7 days", "7 din tak sharab nahi", "avoid sun for 14 days": advice said between
// medicine details. Taken out of the medicine so its numbers are never read as a dose or duration.
const ADVICE_CLAUSE_RE = /\b(?:avoid|alcohol|sharab|sharaab|daaru|daru|madyam|smoking|cigarettes?|driving|sun ?light|sun|dhoop|spicy|oily|fried|salt|namak|uppu|sweets?|mithai|teepi|junk|cold drinks?|tea|coffee|chai|ghee|non[\s-]?veg)\b/i;
const DOSE_WORDS_RE = /\d\s*(?:mg|mcg|ml|gm|g|iu)\b|\b(?:stop|band|vaddu|aapandi|apandi)\b/i;
const isAdviceClause = (c) => ADVICE_CLAUSE_RE.test(c) && !DOSE_WORDS_RE.test(c) && !FREQ_RULES.some((r) => r.re.test(c));

function splitMedicationSegment(seg) {
  const clauses = seg.split(CLAUSE_SPLIT);
  const own = [clauses[0]];
  const leftovers = [];
  let stillMedicine = true;
  for (let i = 1; i < clauses.length; i++) {
    const c = clauses[i];
    // Advice said after a medicine ("drink plenty of fluids", "steam inhalation"), but never a detail of the
    // medicine itself ("no more than 3 times a day", "do not take on an empty stomach").
    const medDetail = /^\s*(?:no more than|not more than|do not (?:take|give)|don'?t (?:take|give)|never (?:take|give))\b/i.test(c) || /\b(?:empty stomach|khali pet|after food|before food|after meals?|before meals?)\b/i.test(c);
    const adviceStart = /^\s*(?:drink|avoid|take rest|rest|eat|reduce|increase|walk|exercise|do |use |apply|steam|gargle|monitor|check|no |plenty|paani|pani|neellu|aaram)/i.test(c) && !DOSE_WORDS_RE.test(c) && !medDetail;
    if (stillMedicine && (isAdviceClause(c) || adviceStart)) leftovers.push(c.trim().replace(/^(?:(?:actually|also|and|aur|plus|i mean)\s+)+/i, ''));
    else if (stillMedicine && (!c.trim() || MED_ATTR_TEST.test(c))) own.push(c);
    else {
      stillMedicine = false;
      if (c.trim()) leftovers.push(c.trim());
    }
  }
  return { own: own.join(', '), leftovers };
}

// ---------- patient, complaints, findings ----------
const SYMPTOMS = [
  ['Dry cough', /\b(?:dry cough|sukhi khansi|sookhi khansi|sukhi khaansi|podi dagu)\b/i],
  ['Cough', /\b(?:cough|coughing|khansi|khaansi|dagu)\b/i],
  ['Fever', /\b(?:fever|feverish|bukhar|bukhaar|jwaram|jvaram|jvaramu)\b/i],
  ['Cold / runny nose', /\b(?:cold|runny nose|running nose|nazla|zukaam|jukam|jalubu)\b/i],
  ['Headache', /\b(?:headache|head ache|sir dard|sar dard|sir mein dard|sar mein dard|tala noppi|talanoppi)\b/i],
  ['Abdominal pain', /\b(?:stomach pain|stomach ache|abdominal pain|abdomen pain|tummy pain|pet dard|pet mein dard|pait dard|kadupu noppi|kadupunoppi)\b/i],
  ['Vomiting', /\b(?:vomiting|vomit|vomits|ulti|ultiyan|ultee|vanthulu|vaanthulu|vantulu|vanti|vaanti|vamtulu)\b/i],
  ['Loose motions', /\b(?:loose motions?|loose stools?|diarrh(?:o)?ea|dast|daast|virechanalu|virochanalu)\b/i],
  ['Nausea', /\b(?:nausea|nauseous|ji machalna|jee machlana|vikaram)\b/i],
  ['Body ache', /\b(?:body ache|body pain|bodyache|badan dard|badan mein dard|olu noppulu|ollu noppulu|vollu noppulu)\b/i],
  ['Sore throat', /\b(?:sore throat|throat pain|gale mein dard|gala dard|gala kharab|gonthu noppi|gontu noppi)\b/i],
  ['Breathlessness', /\b(?:breathlessness|shortness of breath|breathing difficulty|difficulty breathing|saans phoolna|saans ki takleef|aayasam|ayasam)\b/i],
  ['Weakness', /\b(?:weakness|fatigue|tiredness|kamzori|kamjori|neerasam|nirasam)\b/i],
  ['Dizziness', /\b(?:dizziness|giddiness|dizzy|chakkar|kallu tiragadam)\b/i],
  ['Chest pain', /\b(?:chest pain|chest heaviness|chest tightness|chest discomfort|heaviness in (?:the )?chest|seene mein dard|chhati mein dard|chhaati mein dard|chathi noppi|chaati noppi)\b/i],
  ['Burning urination', /\b(?:burning (?:urination|micturition)|burning while passing urine|peshab mein jalan|mootram manta|urine lo manta)\b/i],
  ['Rash / itching', /\b(?:rash|rashes|itching|itchy|khujli|kharish|duradalu|dhuradalu)\b/i],
  ['Joint pain', /\b(?:joint pains?|jodon mein dard|jodo mein dard|ghutno mein dard|ghutne mein dard|ghutnon mein dard|keellu noppulu|kilu noppulu)\b/i],
  ['Acidity', /\b(?:acidity|heartburn|khatti dakar|gas trouble|gas problem)\b/i],
  ['Back pain', /\b(?:back pain|backache|kamar dard|kamar mein dard|nadumu noppi)\b/i],
  ['Constipation', /\b(?:constipation|kabz|kabj|qabz|malabaddhakam)\b/i],
  ['Palpitations', /\b(?:palpitations?|dhadkan|ghabrahat|gundelu dadaga)\b/i],
  ['Sneezing', /\b(?:sneezing|sneezes|chheenk|chhink|tummulu)\b/i],
  ['Loss of appetite', /\b(?:loss of appetite|no appetite|not eating well|bhookh nahi|bhookh nahin|bhook nahi|aakali ledu|akali ledu)\b/i],
];

// A complaint about a part of the body, kept in the words said: "shoulder and neck stiffness", "left knee pain",
// "swelling of both feet", "pain in the right shoulder", "gardan mein dard", "meda noppi". The fixed list above
// runs first, so "back pain", "chest pain" and "joint pain" keep their usual names.
const BODY_PART = '(?:neck|shoulders?|knees?|ankles?|wrists?|elbows?|hips?|legs?|arms?|hands?|foot|feet|heels?|fingers?|toes?|calf|calves|thighs?|muscles?|ears?|eyes?|tooth|teeth|jaw|waist|lower back|upper back|spine'
  + '|gardan|gala|kandha|kandhe|kandhon|ghutna|ghutne|ghutnon|pair|pairon|paon|haath|haathon|kaan|aankh|aankhon|daant|kamar|edi'
  + '|meda|bhujam|bhujalu|mokalu|mokallu|kaallu|kalu|chetulu|cheyyi|chevi|kannu|kallu|pallu|nadumu)';
const BODY_SIDE = '(?:(?:left|right|both|baayen|daayen|baaye|daaye|edama|kudi|rendu)\\s+)';
const BODY_PROBLEM = '(?:pain|pains|ache|aches|stiffness|stiff|swelling|swollen|cramps?|numbness|tingling|weakness|itching|redness|discharge|injury|sprain'
  + '|dard|sujan|soojan|akdan|akadan|jakdan|jalan|noppi|noppulu|vapu|vaapu|timmirlu)';
const BODY_LIST = `${BODY_SIDE}?${BODY_PART}(?:\\s*(?:,|and|&|aur|mariyu)\\s*${BODY_SIDE}?${BODY_PART})*`;
const BODY_SYMPTOM_RE = new RegExp(`\\b(?:${BODY_LIST}\\s+(?:(?:mein|me|lo|ka|ki|ke)\\s+)?${BODY_PROBLEM}`
  + `|${BODY_PROBLEM}\\s+(?:in|of|on|at|over)\\s+(?:(?:the|my|his|her)\\s+)?${BODY_LIST})\\b`, 'gi');

const LEVEL_WORDS = [
  [/^(?:normal|theek|thik|baagundi|bagundi|ok|okay|fine)$/i, 'normal'],
  [/^(?:high|ekkuva|ekkuvaga|ekkuva ga|zyada|jyada|badha|badha hua|raised|elevated)$/i, 'high'],
  [/^(?:low|takkuva|thakkuva|kam|less)$/i, 'low'],
];
const level = (w) => (LEVEL_WORDS.find(([re]) => re.test(w.trim())) || [null, null])[1];

function detectFindings(clause) {
  const out = [];
  const LEVEL = '(normal|theek|thik|baagundi|bagundi|ok|okay|fine|high|ekkuva(?:\\s*ga)?|ekkuvaga|zyada|jyada|badha(?: hua)?|raised|elevated|low|takkuva|thakkuva|kam)';
  let m = clause.match(new RegExp(`\\b(?:bp|blood pressure)${VITAL_LINK}(\\d{2,3})\\s*(?:${BP_SEP}\\s*|\\s+)(\\d{2,3})\\b(?!\\s*(?:days?|din|weeks?|months?|years?|hours?|minutes?|mins?)\\b)`, 'i'));
  if (m) out.push(`BP ${m[1]}/${m[2]} mmHg`);
  else if ((m = clause.match(new RegExp(`\\b(?:bp|blood pressure)${VITAL_LINK}${LEVEL}\\b`, 'i')))) {
    out.push(`BP ${level(m[1])}`);
  }
  m = clause.match(new RegExp(`\\b(?:blood sugar|sugar|glucose)\\s*(?:levels?)?${VITAL_LINK}(?:are\\s+)?${LEVEL}\\b`, 'i'));
  if (m) out.push(`Blood sugar ${level(m[1])}`);
  else if ((m = clause.match(new RegExp(`\\b(?:blood sugar|sugar|glucose|rbs|fbs|grbs)\\s*(?:levels?)?${VITAL_LINK}(?:are\\s+)?(\\d{2,3})\\b`, 'i')))) out.push(`Blood sugar ${m[1]} mg/dL`);
  if ((m = clause.match(new RegExp(`\\b(?:temp|temperature)${VITAL_LINK}(\\d{2,3}(?:\\.\\d)?)\\b`, 'i')))) out.push(`Temperature ${m[1]}°${Number(m[1]) > 45 ? 'F' : 'C'}`);
  if ((m = clause.match(new RegExp(`\\b(?:spo2|sp o2|oxygen|saturation)${VITAL_LINK}(\\d{2,3})\\b`, 'i')))) out.push(`SpO2 ${m[1]}%`);
  if ((m = clause.match(new RegExp(`\\b(?:pulse(?: rate)?|heart rate)${VITAL_LINK}(\\d{2,3})\\b`, 'i')))) out.push(`Pulse ${m[1]}/min`);
  if ((m = clause.match(new RegExp(`\\b(?:respiratory rate|resp rate|breathing rate|rr)${VITAL_LINK}(\\d{1,2})\\b`, 'i')))) out.push(`RR ${m[1]}/min`);
  // A weight in pounds is converted: "Weight 150 pounds" read as 150 kg would skew every child dose check.
  if ((m = clause.match(new RegExp(`\\b(?:weight|wt|vajan|vazan|baruvu)${VITAL_LINK}(\\d{1,3}(?:\\.\\d)?)\\s*(?:lbs?|pounds?)\\b`, 'i')))) {
    out.push(`Weight ${Math.round(Number(m[1]) * 0.45359237 * 10) / 10} kg (${m[1]} lb)`);
  } else if ((m = clause.match(new RegExp(`\\b(?:weight|wt|vajan|vazan|baruvu)${VITAL_LINK}(\\d{1,3}(?:\\.\\d)?)\\s*(?:kg|kgs|kilo|kilos|kilograms?)?\\b`, 'i')))) out.push(`Weight ${m[1]} kg`);
  // Height in feet and inches, as most patients say it ("5 feet 6 inches", "5 ft 6"), in cm.
  if ((m = clause.match(new RegExp(`\\b(?:height|ht)${VITAL_LINK}([3-7])\\s*(?:feet|foot|ft)(?:\\s*(?:and\\s*)?(\\d{1,2})\\s*(?:inches|inch|in)?)?(?![\\d.])`, 'i'))) && !(Number(m[2]) > 11)) {
    out.push(`Height ${Math.round(Number(m[1]) * 30.48 + Number(m[2] || 0) * 2.54)} cm (${m[1]} ft${m[2] ? ` ${m[2]} in` : ''})`);
  } else if ((m = clause.match(new RegExp(`\\b(?:height|ht)${VITAL_LINK}(\\d{2,3}(?:\\.\\d)?)\\s*(?:cm|cms|centimet(?:er|re)s?)?\\b`, 'i'))) && Number(m[1]) >= 40) out.push(`Height ${m[1]} cm`);
  return out;
}

function detectSymptoms(clause) {
  const out = [];
  let rest = clause;
  for (const [label, re] of SYMPTOMS) {
    const m = rest.match(re);
    if (m) {
      out.push({ label, at: m.index });
      rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length);
    }
  }
  for (const m of rest.matchAll(BODY_SYMPTOM_RE)) out.push({ label: sentence(m[0].replace(/\s+/g, ' ')), at: m.index });
  // Keep the order in which the doctor said them.
  return out.sort((a, b) => a.at - b.at).map((s) => s.label);
}

/**
 * The complaints in words said for the Complaints box ("add complaint shoulder and neck stiffness for 3 days",
 * the Complaints 🎙): the usual names when every part is a known complaint ("fever and cough" → Fever, Cough),
 * otherwise the words as said, as one complaint, so nothing is dropped. The duration goes to each.
 */
export function complaintsFrom(text) {
  const t = normalizeText(text).replace(/\s+/g, ' ').trim();
  const days = detectSince(t);
  const words = t.replace(new RegExp(`\\b(?:(?:since|for|from|past|last)\\s+)?\\d+(?:\\.\\d+)?\\s*(?:${TIME_UNITS}|${YEAR_UNITS})\\b(?:\\s+(?:se|nundi|ninchi|back|ago))?`, 'gi'), ' ')
    .replace(/\b(?:since|from) yesterday\b|\b(?:kal se|ninna nundi|ninnati nundi)\b/gi, ' ')
    .replace(/^[\s,.;:-]+|[\s,.;:-]+$/g, '').replace(/\s+/g, ' ').trim();
  if (!words) return [];
  // Known names only when nothing else was said: "fever and cough" → Fever, Cough; "fever with chills" stays as said.
  let rest = words;
  for (const [, re] of SYMPTOMS) rest = rest.replace(new RegExp(re.source, 'gi'), ' ');
  rest = rest.replace(BODY_SYMPTOM_RE, ' ').replace(/\b(?:and|aur|mariyu|also|mild|severe|patient|has|having|complains?|of)\b|[,;&]/gi, ' ').trim();
  const known = detectSymptoms(words);
  const labels = known.length && !rest ? known : [sentence(words)];
  return labels.map((symptom) => ({ symptom, durationDays: days }));
}

// "joint pain since 2 years", "for 1.5 years", "2 saal se", "rendu samvatsaralu nundi": a duration, not an age.
const YEAR_UNITS = 'years?|yrs?|saal|sal|varsham|samvatsaralu|samvatsaram|ella|endlu|yellu';
const YEARS_SINCE_RE = new RegExp(`\\b(?:since|for|from|past|last)\\s+(\\d+(?:\\.\\d+)?)\\s*(?:${YEAR_UNITS})\\b|\\b(\\d+(?:\\.\\d+)?)\\s*(?:${YEAR_UNITS})\\s+(?:se|nundi|ninchi|from|back)\\b`, 'i');
const SINCE_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${TIME_UNITS})\\b`, 'i');
function detectSince(clause) {
  const m = clause.match(SINCE_RE);
  if (m) return Math.round(Number(m[1]) * unitToDays(m[2]));
  const y = clause.match(YEARS_SINCE_RE);
  if (y) return Math.round(Number(y[1] || y[2]) * 365);
  if (/\b(?:since yesterday|from yesterday|kal se|ninna nundi|ninnati nundi)\b/i.test(clause)) return 1;
  return null;
}

// "Patient Rajesh", "name is Rajesh", Hindi "patient ka naam Sunita (hai)", Telugu "patient peru Lakshmi".
const NAME_PREFIX = /^(?:(?:patient|pt)\b\.?\s*(?:(?:ka|ki|ke)\s+)?(?:(?:name|naam|peru)\b\s*)?|(?:name|naam|peru)\b\s*)(?:is|hai|:|-)?\s*/i;
const HONORIFIC_PRE = /^(?:mr|mrs|ms|miss|smt|shri|sri|shrimati|kumari|master|baby|dr)\.?\s+/i;
const HONORIFIC_POST = /\s+(?:garu|gaaru|ji|jee|sir|madam|amma|anna|akka|bhai|bhaiya|behen|didi|aunty|uncle)$/i;
const AGE_RE = new RegExp(`\\b(?:aged?\\s*(?:is|:)?\\s*)?(\\d{1,3}(?:\\.\\d)?)\\s*(?:${AGE_UNITS})\\b`, 'gi');
// The first age in a clause that is not a duration ("since 2 years", "2 saal se").
function matchAge(c) {
  for (const m of c.matchAll(AGE_RE)) {
    const before = c.slice(0, m.index);
    const after = c.slice(m.index + m[0].length);
    if (/\b(?:since|for|from|past|last)\s*$/i.test(before) || /^\s*(?:se|nundi|ninchi|from|back|ago)\b/i.test(after)) continue;
    return m;
  }
  return null;
}
const AGE_PREFIX_RE = /\baged?\s*(?:is|:)?\s*(\d{1,3})\b/i;
// Babies: "6 months", "age 6 months", "6 mahine ka bachcha", "6 nelala papa". Only after an age word or
// before a baby/old word, so "cough for 2 months" stays a duration. Stored as years (6 months = 0.5).
const MONTH_AGE = '(\\d{1,2})\\s*(?:months?|mahine|mahina|nelalu|nela|nelala)';
const AGE_MONTHS_RE = new RegExp(`\\b(?:aged?|umar|umr|umra|vayasu|aayu)\\s*(?:is|:)?\\s*${MONTH_AGE}\\b|\\b${MONTH_AGE}\\s*(?:old|ka|ki|ke|baby|bachcha|bacha|bachchi|papa|baabu|babu)\\b`, 'i');
// Right after "6 months" these mean it is the age: "6 months male", "6 months old", "6 mahine ka bachcha".
const AGE_WORD_AFTER = /^(?:male|female|mail|femail|gents|ladies|boy|girl|baby|old|ka|ki|ke|purush|mahila|ladka|ladki|bachcha|bacha|bachchi|papa|babu|baabu|abbayi|ammayi|aada|maga|magavadu|m|f)$/i;
const monthsToYears = (m) => Math.round((Number(m) / 12) * 100) / 100;
const SEX_WORDS = /\b(?:male|female|femail|feemale|mail|meyil|meil|man|woman|lady|ladies|lediz|ledis|gents|gent|boy|girl|purush|mahila|aurat|ladka|ladki|abbayi|ammayi|aada|aadadi|aadavaru|adavaru|aadavaaru|magavaru|magavadu|maga)\b/gi;
const NOT_A_NAME = /^(?:and|temp|temperature|weight|wt|pulse|spo2|oxygen|height|mobile|phone|contact|advice|advise|diagnosis|dx|drink|note|notes|vitals|aur|with|has|having|complains|c\/o|age|aged|years?|male|female|the|a|an|for|since|of|prescribe|start|give|review|patient|sugar|bp|levels?|no|yes|ok|hai|ka|ki|ke|peru|naam)$/i;

function detectSex(text) {
  // Also as speech recognition writes an Indian accent: "femail", "mail", "ladies", "gents", Telugu "meyil".
  if (/\b(?:female|femail|feemale|woman|lady|ladies|lediz|ledis|girl|mahila|aurat|ladki|ammayi|aada|aadadi|aadavaru|adavaru|aadavaaru)\b/i.test(text)) return 'Female';
  if (/\b(?:male|mail|meyil|meil|man|gents|gent|boy|purush|ladka|abbayi|magavaru|magavadu|maga)\b/i.test(text)) return 'Male';
  // Hindi script for "male" spoken with an accent comes back as "मैं" / "मेन" (main, men): only taken right
  // after an age and before the end of the clause ("35 saal main", "35 saal men, bukhar"), since "main" is
  // also "I" ("main thik hun").
  if (/\b\d{1,3}\s*(?:saal|sal|years?|yrs?|varsham|samvatsaralu|ella|endlu)\s+(?:main|men|mel)\s*(?:$|[,.;।]|\s+(?:hai|he|patient|mobile|phone|number|bp|weight|temperature|temp|pulse|sugar|bukhar|bukhaar|fever|pet|sar|khansi|ulti|dard|aur|and)\b)/i.test(text)) return 'Male';
  const m = text.match(/\b\d{1,3}\s*(?:years?|yrs?|y)?\s*[/,]?\s*(m|f)\b/i);
  if (m) return m[1].toLowerCase() === 'm' ? 'Male' : 'Female';
  return '';
}

function extractName(clause, hasPrefix) {
  // "Baby of Lakshmi" (a newborn is registered by the mother's name), "B/O Lakshmi", "baby girl of Lakshmi".
  const babyOf = clause.replace(NAME_PREFIX, '').trim().match(/^(?:baby|b\/o|bo)\s+(?:(?:boy|girl)\s+)?of\s+(.+)$|^b\/o\s+(.+)$/i);
  if (babyOf) {
    const r = extractName(babyOf[1] || babyOf[2], true);
    return { ...r, name: r.name ? `Baby of ${r.name}` : '' };
  }
  let c = clause.replace(NAME_PREFIX, '').trim().replace(HONORIFIC_PRE, '');
  const tokens = c.split(/\s+/);
  const nameTokens = [];
  let i = 0;
  for (; i < tokens.length && nameTokens.length < 3; i++) {
    const tok = tokens[i];
    if (!/^[a-z][a-z.'-]*$/i.test(tok) || NOT_A_NAME.test(tok) || SEX_WORDS.test(tok)) break;
    SEX_WORDS.lastIndex = 0;
    nameTokens.push(tok);
  }
  SEX_WORDS.lastIndex = 0;
  // Speech often has no commas ("rajesh 42 saal male bukhar ..."). Words directly followed by an
  // age are a name unless they are themselves a symptom ("fever 3 days").
  const lead = nameTokens.join(' ');
  const followedByAge = nameTokens.length > 0 && /^\d{1,3}$/.test(tokens[i] || '') && Number(tokens[i]) <= 120
    && !detectSymptoms(lead).length && !detectFindings(lead).length;
  if (!hasPrefix && !followedByAge && (detectSymptoms(c).length || detectFindings(c).length)) return { name: '', age: null, rest: clause };
  let name = nameTokens.join(' ').replace(HONORIFIC_POST, '').trim();
  if (/^(?:garu|gaaru|ji|jee)$/i.test(name)) name = '';
  let age = null;
  const restTokens = tokens.slice(i);
  while (/^(?:hai|is|garu|gaaru|ji)$/i.test(restTokens[0] || '') && /^\d/.test(restTokens[1] || '')) restTokens.shift(); // "naam Ravi hai 6 mahine"
  const durationNext = /^(?:days?|din|dino|dinon|roju|rojulu|rojula|rojuluga|weeks?|hafte|hafta|vaaram|varam|varalu|hours?|ghante)$/i.test(restTokens[1] || '')
    || (/^(?:months?|mahine|mahina|nelalu|nela|nelala)$/i.test(restTokens[1] || '') && !AGE_WORD_AFTER.test(restTokens[2] || '')
      && detectSymptoms(restTokens.slice(2, 4).join(' ')).length > 0) // "Ravi 3 months cough": a duration
    || /^(?:se|nundi|ninchi|from|back)$/i.test(restTokens[2] || '');
  if (durationNext) {
    // a duration, left in the rest for the complaint
  } else if (restTokens[0] && /^\d{1,2}$/.test(restTokens[0]) && /^(?:months?|mahine|mahina|nelalu|nela|nelala)$/i.test(restTokens[1] || '')) {
    age = monthsToYears(restTokens.shift()); // "Ravi 6 months": a baby, not 6 years
    restTokens.shift();
  } else if (restTokens[0] && /^\d{1,3}(?:\.\d)?$/.test(restTokens[0]) && Number(restTokens[0]) <= 120) {
    age = Number(restTokens.shift());
  }
  // "K Srinivas" → "K. Srinivas": an initial keeps its full stop.
  return { name: titleCase(name).replace(/\b([A-Z])\s(?=[A-Z])/g, '$1. '), age, rest: restTokens.join(' ') };
}

const IGNORABLE = /^(?:prescribe[ds]?|start(?:ed)?|give|given|rx|medicines?|medications?|advised|advice|plan|treatment|tab|tablets?|caps?|take|and|aur|so|ok|okay)$/i;

// A newborn's age in days or weeks: "10 days old", "2 weeks old", "10 din ka". Stored in years (10 days = 0.027).
const AGE_DAYS_RE = /\b(\d{1,2})\s*(days?|din|dino|weeks?|hafte|hafta)\s*(?:old|ka|ki|ke|baby|bachcha)\b/i;
// "10 days old" is a newborn's age only in the patient's own details: with "baby" / "newborn" / a "Baby of …"
// name, or said on its own right after the name. Next to a complaint it is how long the complaint has lasted
// ("cough 1 week old", "bukhar 3 din ka hai", "3 days old cough"), never the age.
const NEWBORN_RE = /\b(?:baby|b\/o|newborn|new born|neonate|infant|bachcha|bacha|shishu|pasibidda)\b/i;
function isNewbornAge(c, dm, raw, name, nameHere, idx) {
  const before = c.slice(0, dm.index);
  if (detectSymptoms(before).length) return false;
  if (NEWBORN_RE.test(raw) || /^(?:baby of|newborn)\b/i.test(name || '')) return true;
  if (!/\bold\b/i.test(dm[0]) || detectSymptoms(c.slice(dm.index + dm[0].length)).length) return false;
  return !before.replace(SEX_WORDS, ' ').replace(/[\s,]+/g, '') && (nameHere || idx <= 2);
}

function parseHeader(header, expectName = true) {
  // "K. Srinivas": the full stop after an initial does not end the clause (it would leave "K" as the name).
  header = header.replace(/(^|[\s,])([a-z])\.(?=\s*(?:[a-z]{2,}\b|[a-z]\.))/gi, '$1$2 ');
  const patient = { name: '', age: null, sex: detectSex(header) };
  const complaints = [];
  const findings = [];
  const leftovers = [];
  let fallbackDuration = null;
  const undated = [];
  const clauses = header.split(CLAUSE_SPLIT).map((s) => s.trim()).filter(Boolean);
  clauses.forEach((raw, idx) => {
    let c = raw;
    let nameHere = false;
    if (expectName && !patient.name) {
      const hasPrefix = NAME_PREFIX.test(c);
      if (hasPrefix || idx === 0) {
        const r = extractName(c, hasPrefix);
        if (r.name) {
          patient.name = r.name;
          if (r.age != null && patient.age == null) patient.age = r.age;
          c = r.rest;
          nameHere = true;
        }
      }
    }
    if (patient.age == null) {
      const dm = c.match(AGE_DAYS_RE);
      if (dm && isNewbornAge(c, dm, raw, patient.name, nameHere, idx)) {
        patient.age = Math.round((Number(dm[1]) * (/^(?:weeks?|hafte|hafta)$/i.test(dm[2]) ? 7 : 1) / 365) * 1000) / 1000;
        c = c.replace(dm[0], ' ');
      }
    }
    if (patient.age == null) {
      const mm = c.match(AGE_MONTHS_RE);
      if (mm) { patient.age = monthsToYears(mm[1] || mm[2]); c = c.replace(mm[0], ' '); }
    }
    if (patient.age == null) {
      const am = matchAge(c) || c.match(AGE_PREFIX_RE);
      if (am && Number(am[1]) <= 120) {
        patient.age = Number(am[1]);
        c = c.replace(am[0], ' ');
      } else if (idx <= 2 && /^\s*\d{1,2}\s*(?:months?|mahine|mahina|nelalu|nela|nelala)(?:\s+old)?\s*$/i.test(c)) {
        patient.age = monthsToYears(c.match(/\d+/)[0]); // "Ravi, 6 months, male"
        c = '';
      } else if (/^\s*\d{1,3}\s*$/.test(c) && Number(c) <= 120 && idx <= 2) {
        patient.age = Number(c);
        c = '';
      }
    }
    c = c.replace(SEX_WORDS, ' ').replace(/\s+/g, ' ').trim();
    SEX_WORDS.lastIndex = 0;
    if (!c) return;
    // Advice, not a complaint: "avoid cold drinks", "do not drink cold water", "sponging if fever is high".
    const symptoms = ADVICE_LEAD_RE.test(c) ? [] : detectSymptoms(c);
    const fnd = detectFindings(c);
    findings.push(...fnd);
    const since = detectSince(c);
    for (const s of symptoms) {
      const item = { symptom: s, durationDays: since };
      complaints.push(item);
      if (since == null) undated.push(item);
    }
    if (!symptoms.length && since != null && fallbackDuration == null) fallbackDuration = since;
    if (!symptoms.length && !fnd.length && !IGNORABLE.test(c)) leftovers.push(c);
  });
  if (fallbackDuration != null) undated.forEach((u) => { u.durationDays = fallbackDuration; });
  const seen = new Set();
  return {
    patient,
    complaints: complaints.filter((c) => (seen.has(c.symptom) ? false : seen.add(c.symptom))),
    findings: [...new Set(findings)],
    leftovers,
  };
}

// ---------- follow-up, diagnosis, advice ----------
const FOLLOW_RES = [
  new RegExp(`\\b(?:review|follow[\\s-]?up|come back|come again|see me|revisit|re-?visit|recheck|check[\\s-]?up|next visit)\\s*(?:in|after|on|within)?\\s*(\\d+(?:\\.\\d+)?)\\s*(${TIME_UNITS})\\b(?:\\s*(?:ke\\s+)?(?:baad|tarvata|taruvata|later))?`, 'i'),
  new RegExp(`\\b(\\d+(?:\\.\\d+)?)\\s*(${TIME_UNITS})\\s*(?:ke\\s+)?(?:baad|tarvata|taruvata|later)\\s*(?:review|follow[\\s-]?up|dikhayein|dikhaiye|dikhana|dikhao|aana|aaiye|aayiye|randi|raavali|ravali|come)?\\b`, 'i'),
  // "..., after a week." on its own: come back in a week.
  new RegExp(`(?:^|[;,.])\\s*(?:and\\s+|then\\s+)?after\\s+(\\d+)\\s*(${WEEK_UNITS}|${MONTH_UNITS})\\s*(?=[;,.]|$)`, 'i'),
];
const REVIEW_IF_RE = /\b(?:review|come back|revisit)\s+(?:earlier\s+)?if\s+([^;,.]+)/i;
// The diagnosis ends at punctuation or, in unpunctuated speech, where the medicines start
// ("diagnosis viral fever paracetamol 650 mg ...").
const DX_STOP = ['prescribe[ds]?', 'rx', 'tab', 'tablets?', 'start', 'give', 'advice', 'medicines?',
  ...FORMULARY.flatMap((e) => [e.name.toLowerCase(), ...e.aliases]).map(escapeRe)].join('|');
const DIAGNOSIS_RE = new RegExp(`\\b(?:diagnosis|dx|impression|provisional diagnosis|probable|likely|suspected|looks like)\\s*(?:is|:|-|of)?\\s*([a-z][a-z0-9 '/-]{2,48}?)\\s*(?=[;,.]|$|\\s+(?:${DX_STOP})\\b|\\s+[a-z-]+\\s+\\d)`, 'i');
// A common OPD diagnosis said on its own, without "diagnosis", as a whole clause: "Viral fever. Paracetamol ...".
// Only a whole clause counts, so "fever for 3 days" stays a complaint.
const KNOWN_DIAGNOSES = ['viral fever', 'viral infection', 'urti', 'upper respiratory (?:tract )?infection', 'lrti', 'common cold',
  'pharyngitis', 'tonsillitis', 'sinusitis', 'allergic rhinitis', 'bronchitis', 'asthma', 'pneumonia', 'otitis media',
  'gastritis', 'gastroenteritis', 'acid peptic disease', 'apd', 'gerd', 'acidity', 'dyspepsia', 'food poisoning', 'dysentery',
  'uti', 'urinary tract infection', 'hypertension', 'type 2 diabetes(?: mellitus)?', 'diabetes(?: mellitus)?', 't2dm', 'dm',
  'migraine', 'tension headache', 'vertigo', 'anaemia', 'anemia', 'hypothyroidism', 'dengue', 'typhoid', 'enteric fever', 'malaria',
  'conjunctivitis', 'dermatitis', 'fungal infection', 'scabies', 'osteoarthritis', 'low back pain', 'sprain'].join('|');
const KNOWN_DIAGNOSIS_RE = new RegExp(`(?:^|[;,.])\\s*((?:(?:acute|chronic|mild|suspected|seasonal)\\s+)?(?:${KNOWN_DIAGNOSES}))\\s*(?=[;,.]|$)`, 'i');
/** The advice in the doctor's words: "Advice, drink water." / "Advise him to rest" → "drink water" / "rest". */
export function adviceWords(text) {
  return String(text || '').trim()
    .replace(/^(?:(?:give|add)\s+)?(?:advice|advise[sd]?|salaha|salah|suggestion|सलाह|సలహా)\s*(?:is|that|[:,.;-])?\s*/i, '')
    .replace(/^(?:(?:him|her|them|the patient|patient)\s+)?(?:to\s+)(?=\w)/i, '')
    .replace(/[\s.]+$/, '').trim();
}
// A clause that starts like advice: what the patient should do ("avoid…", "keep the wound clean", "wear a mask").
const ADVICE_LEAD_RE = /^\s*(?:(?:add\s+)?advi[cs]e[sd]?\s*(?:is|to|that|:|-)?\s*)?(?:avoid|don'?t|do not|never|drink|eat|take (?:\w+ )?rest|bed rest|keep|wear|use|apply|elevate|tepid|sponging|reduce|increase|walk|exercise|gargle|steam|hand hygiene)\b/i;
const ADVICE_HINT = /\b(?:drink|water|fluids?|rest|avoid|alcohol|sharab|sharaab|daaru|smoking|driving|sun|dhoop|stop|steam|gargles?|diet|exercises?|physiotherapy|physio|yoga|walking|meditation|pranayama?|walk|sleep|salt|namak|uppu|sweets?|mithai|teepi|junk|cold drinks?|tea|coffee|chai|ghee|non[\s-]?veg|oily|spicy|fried|paani|pani|aaram|parhez|neellu|vishranti|warm|plenty|light food|soft diet|monitor|check sugar|check bp)\b/i;

// A note: "Note: came with her son", "nurse notes allergic to penicillin", "doctor's note …", and नोट / नोट्स /
// నోట్ / నోట్స్ as the app romanizes them ("note", "nots"). In a dictation the note is the speaker's words up to
// the end of the sentence, or up to the next field said by name or a vital ("advice …", "BP …", "review …").
const NOTE_LABEL = "(?:(?:the\\s+)?(?:nurse'?s?|nurses'|nars|doctor'?s?|daktar|doktar|my|clinic|important)\\s+)?(?:note|notes|nots)";
const NOTE_STOP = '(?:advice|advise|salah|salaha|diagnosis|dx|vitals|bp|blood pressure|temperature|temp|pulse|weight|spo2|mobile|phone|review|follow ?up)';
// Speech recognition rarely adds full stops, so a complaint with its duration ("fever for 2 days", "2 din se
// bukhar") also ends the note.
const NOTE_SYMPTOM = `(?:${SYMPTOMS.map(([, re]) => re.source).join('|')})`;
const NOTE_COMPLAINT = `${NOTE_SYMPTOM}\\s+(?:(?:for|since|from)\\s+)?\\d|\\b\\d+\\s*(?:days?|din|rojulu|weeks?|hafte|months?)\\s+(?:se\\s+|nundi\\s+)?${NOTE_SYMPTOM}`;
const NOTE_IN_DICTATION_RE = new RegExp(`\\b${NOTE_LABEL}(?:\\s+(?:down|that))?\\s*[:,-]?\\s+(.+?)\\s*(?=[.;!?।](?:\\s|$)|\\n|$|\\b${NOTE_STOP}\\b|${NOTE_COMPLAINT})`, 'gi');

export function findFollowUp(text) {
  for (const re of FOLLOW_RES) {
    const m = text.match(re);
    if (m) return { days: Math.round(Number(m[1]) * unitToDays(m[2])), match: m[0] };
  }
  return null;
}

const sentence = (s) => {
  const t = String(s || '').trim().replace(/[.;,]+$/, '');
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
};

// Two mentions of one medicine with different strengths or frequencies ("Paracetamol 650 mg SOS,
// Paracetamol 500 mg TDS") are two orders: both are kept (validateRecord asks the doctor), never merged.
function conflictingOrders(a, b) {
  return (a.strength != null && b.strength != null && Number(a.strength) !== Number(b.strength))
    || (!!a.frequency && !!b.frequency && a.frequency !== b.frequency);
}

function mergeDuplicateMedications(meds, { keepConflicts = false } = {}) {
  const out = [];
  for (const m of meds) {
    const existing = out.find((x) => x.drug.toLowerCase() === m.drug.toLowerCase() && !(keepConflicts && conflictingOrders(x, m)));
    if (!existing) { out.push(m); continue; }
    for (const [k, v] of Object.entries(m)) {
      if (v !== null && v !== '' && v !== false) existing[k] = v;
    }
  }
  return out;
}

/**
 * Merge a record parsed from extra dictation ("add more") into an existing record.
 * New values win; nothing already there is removed. A medicine mentioned again is updated,
 * a new one is appended. The name is only taken if the record has none yet.
 */
export function mergeRecords(base, extra) {
  const out = JSON.parse(JSON.stringify(base));
  const add = JSON.parse(JSON.stringify(extra || {}));
  const p = add.patient || {};
  out.patient = out.patient || { name: '', age: null, sex: '' };
  if (p.name && !out.patient.name) out.patient.name = p.name;
  if (p.age != null) out.patient.age = p.age;
  if (p.sex) out.patient.sex = p.sex;
  if (p.phone) out.patient.phone = p.phone;
  out.complaints = out.complaints || [];
  for (const c of add.complaints || []) {
    const same = out.complaints.find((x) => x.symptom.toLowerCase() === c.symptom.toLowerCase());
    if (!same) out.complaints.push(c);
    else if (c.durationDays != null) same.durationDays = c.durationDays;
  }
  // A new reading of the same vital replaces the old one ("BP 120/80" replaces "BP 130/80").
  const vitalKey = (f) => String(f).toLowerCase().split(/\s(?=\d|normal|high|low)/)[0].trim();
  out.findings = [...(out.findings || [])];
  for (const f of add.findings || []) {
    const i = out.findings.findIndex((x) => vitalKey(x) === vitalKey(f));
    if (i >= 0) out.findings[i] = f; else if (!out.findings.includes(f)) out.findings.push(f);
  }
  if (add.diagnosis) out.diagnosis = add.diagnosis;
  // "Stop Amlodipine" said in extra dictation takes Amlodipine off the record.
  const stopped = new Set((add.advice || []).map((a) => /^Stop (.+)$/.exec(a)?.[1]?.toLowerCase()).filter(Boolean));
  const baseMeds = (out.medications || []).filter((m) => !stopped.has(String(m.drug || '').toLowerCase()));
  out.medications = mergeDuplicateMedications([...baseMeds, ...(add.medications || [])]);
  out.advice = [...new Set([...(out.advice || []), ...(add.advice || [])])];
  if (add.followUpDays != null) out.followUpDays = add.followUpDays;
  if (add.notes && !String(out.notes || '').includes(add.notes)) out.notes = out.notes ? `${out.notes}\n${add.notes}` : add.notes;
  return out;
}

const PHONE_RE = /(?:\b(?:phone|mobile|contact|cell)\s*(?:number|no\.?)?\s*(?:is|:)?\s*)?((?:\+?91[\s-]?)?\b[6-9]\d{4}[\s-]?\d{5})\b/i;

// ---------- stopped and continued medicines ----------
// "Stop Amlodipine", "no Paracetamol" (at the start of a clause), "Amlodipine band karo",
// "Metformin vaddu / aapandi": the medicine is not prescribed; the advice says "Stop <Drug>".
// "Continue Telmisartan" binds to the medicine after it, never to the one before.
const STOP_PRE_RE = /\b(stop|discontinue|drop|avoid|no more|no|(?:don'?t|dont|do not)\s+(?:continue|give|take))\s+(?:(?:taking|giving|using|the|tab(?:let)?s?|cap(?:sule)?s?|syrup|inj(?:ection)?)\.?\s+)*$/i;
const CONTINUE_PRE_RE = /\b(?:continue|continued|cont|carry on)\s+(?:(?:with|on|taking|the|tab(?:let)?s?|cap(?:sule)?s?|syrup)\.?\s+)*$/i;
const NEGATED_RE = /\b(?:don'?t|dont|do not|never|not|mat)\s*$/i;
const STOP_POST_VERBS = [
  'band\\s+(?:karo|kar\\s+do|kardo|karein|karen|kar\\s+dijiye|kar\\s+dijie|kijiye|kije)', 'bandh\\s+(?:karo|kar\\s+do|karein|karen)',
  'rok\\s+(?:do|dein|den|dijiye|dijie)', 'roko', 'chh?od\\s+(?:do|dein|den)', 'hata\\s+(?:do|dein|den|dijiye|dijie)', 'hatao',
  'mat\\s+(?:do|dena|lo|lena|lijiye|lijie|dijiye|dijie)', 'na\\s+(?:dein|den|lein|len|lijiye)', 'nahi?n?\\s+(?:dena|lena)',
  'a?apandi', 'a?apeyy?andi', 'a?apu', 'maa?nandi', 'maa?neyandi', 'stop', 'stopped', 'to be stopped', 'discontinued?',
].join('|');
// The dose and a dosing code may sit between the medicine and the verb: "Atorvastatin 10 mg OD band kar do".
const STOP_DOSE_PREFIX = '(?:\\d+(?:\\.\\d+)?\\s*(?:mg|mcg|gm|g|ml|iu)?\\s+)?(?:(?:od|bd|bid|tds|tid|qid|qds|hs|sos|daily|once daily|twice daily|three times daily|four times daily|at night|[0-2½]-[0-2½]-[0-2½](?:-[0-2½])?)\\s+)?';
const STOP_DOSE_PREFIX_RE = new RegExp(`^\\s*${STOP_DOSE_PREFIX}`, 'i');
const STOP_POST_RE = new RegExp(`^\\s*${STOP_DOSE_PREFIX}(?:(?:ko|ki|ni|nu|tablet|tablets|tab|goli|matra|maatra)\\s+)?(?:${STOP_POST_VERBS})\\b`, 'i');
const VADDU_RE = new RegExp(`^\\s*${STOP_DOSE_PREFIX}(?:(?:ni|nu|tablet|tab|matra|maatra)\\s+)?(?:vaddu|oddu|vadhu)\\b`, 'i');
// "Stop Amoxicillin if a rash appears", "agar rash ho to Amoxicillin band karo": a condition, not a stop.
const CONDITION_AFTER_RE = /^\s*(?:\d+(?:\.\d+)?\s*(?:mg|mcg|gm|g|ml|iu)?\s+)?(?:if|in case|when|whenever|after|agar|jab)\b/i;
const CONDITION_BEFORE_RE = /\b(?:if|in case|agar|jab|vaste|aithe|ayite)\b[^;,.]*$/i;
const CLAUSE_START_RE = /(?:^|[;,.:])\s*(?:(?:and|also|aur|then|please)\s+)?$/i;
const AFTER_PUNCT_RE = /[;,.:]\s*(?:(?:and|also|aur|then|please)\s+)?$/i;

function planStopsAndContinues(text, mentions) {
  let out = text;
  const actions = mentions.map((mn, i) => {
    const from = i ? mentions[i - 1].end : 0;
    const segEnd = i + 1 < mentions.length ? mentions[i + 1].index : text.length;
    const before = text.slice(from, mn.index);
    const after = text.slice(mn.end, segEnd);
    const a = {};
    let verbStart = mn.index;
    let afterVerb = after;
    const pre = before.match(STOP_PRE_RE);
    if (pre) {
      const lead = before.slice(0, pre.index);
      // "no X" only at the start of a clause, so "Paracetamol 500 no Ibuprofen" is not a stop.
      const atStart = (i === 0 ? CLAUSE_START_RE : AFTER_PUNCT_RE).test(lead);
      const negated = lead.match(NEGATED_RE);
      // "no X" with its own dosing ("..., no Azithromycin 500 mg once daily for 3 days") is a
      // spoken correction, not a stop.
      const dosed = /^no/i.test(pre[1]) && [DURATION_RE, ...FREQ_RULES.map((r) => r.re)].some((re) => re.test(after.split(CLAUSE_SPLIT)[0]));
      if (negated && /^(?:stop|discontinue|drop)/i.test(pre[1])) {
        // "don't stop Amlodipine": keep taking it.
        a.continued = true;
        out = blank(out, from + negated.index, mn.index);
        return a;
      }
      if ((!/^no/i.test(pre[1]) || atStart) && !negated && !dosed) {
        a.stop = /^avoid/i.test(pre[1]) ? 'Avoid' : 'Stop';
        verbStart = from + pre.index;
      }
    }
    if (!a.stop) {
      const post = after.match(STOP_POST_RE) || after.match(VADDU_RE);
      // "Paracetamol 650 mg SOS stop if fever settles": a dosed prescription with a stop condition, not a stop.
      const dosedCondition = post && after.match(STOP_DOSE_PREFIX_RE)[0].trim() && CONDITION_AFTER_RE.test(after.slice(post[0].length).split(CLAUSE_SPLIT)[0]);
      if (post && !dosedCondition) { a.stop = 'Stop'; afterVerb = after.slice(post[0].length); a.post = post[0].replace(STOP_DOSE_PREFIX_RE, '').trim(); }
    }
    if (a.stop) {
      const firstClause = afterVerb.split(CLAUSE_SPLIT)[0];
      const leadClause = text.slice(from, verbStart).split(CLAUSE_SPLIT).pop();
      const cond = leadClause.match(CONDITION_BEFORE_RE);
      if (CONDITION_AFTER_RE.test(firstClause)) a.conditional = { pre: a.post ? '' : a.stop, post: `${a.post || ''} ${firstClause.trim()}`.trim() };
      else if (cond) {
        a.conditional = { pre: cond[0].trim(), post: a.post || '' };
        verbStart = verbStart - leadClause.length + cond.index;
      }
      out = blank(out, verbStart, mn.index);
      return a;
    }
    const cont = before.match(CONTINUE_PRE_RE);
    if (cont) {
      a.continued = true;
      out = blank(out, from + cont.index, mn.index);
    }
    return a;
  });
  return { text: out, actions };
}

// Stopped medicines leave the prescription (also when prescribed earlier in the same dictation) and
// become advice. One prescribed again after the stop (a dose change) keeps the new prescription.
function applyStops(meds, actions) {
  const kept = [];
  const notes = [];
  meds.forEach((m, i) => {
    const a = actions[i] || {};
    if (a.continued && m.durationDays == null) m.ongoing = true;
    if (!a.stop) { kept.push(m); return; }
    if (a.conditional) { notes.push({ text: sentence(`${a.conditional.pre} ${m.drug} ${a.conditional.post}`.replace(/\s+/g, ' ')) }); return; }
    const name = m.drug.toLowerCase();
    for (let k = kept.length - 1; k >= 0; k--) if (kept[k].drug.toLowerCase() === name) kept.splice(k, 1);
    notes.push({ name, text: `${a.stop} ${m.drug}` });
  });
  const advice = notes.filter((n) => !n.name || !kept.some((m) => m.drug.toLowerCase() === n.name)).map((n) => n.text);
  return { medications: kept, advice };
}

// The end of a medicine's words when the doctor took it back: "..., no,", "..., sorry,", "nahi,", "I mean".
const REPLACED_TAIL_RE = /(?:^|[,;.])\s*(?:(?:no|nahi|nahin|nai|kaadu|kadu|(?:i'?m\s+)?sorry|i mean|matlab|actually|correction|rather|scratch that|wait|make it|make that|change(?: it| that)? to)\b[\s,.;:-]*)+$/i;

// ---------- main entry point ----------
/**
 * expectName: false when the patient is already known (voice commands, "add more"), so the first
 * words ("advice drink water", "temperature 101") are never taken as a name.
 */
export function parseTranscript(transcript, { expectName = true, intake = false } = {}) {
  const record = emptyRecord();
  let text = normalizeText(transcript);
  if (!text) return record;

  // Mobile number first, so its digits are never read as an age or a dose.
  const phone = text.match(PHONE_RE);
  if (phone) {
    record.patient.phone = normalizePhone(phone[1]);
    text = text.replace(phone[0], ' , ');
  }

  // A note goes to the Notes box (the nurse's notes are shown to the doctor). In a consultation only a note
  // said before the first medicine counts, so "note: take after food" after a medicine stays with it on the
  // printed prescription. An intake has no medicines, so its note may name one ("known asthmatic on salbutamol").
  const firstMed = intake ? null : findMedicationMentions(text)[0];
  const notesSaid = [...(firstMed ? text.slice(0, firstMed.index) : text).matchAll(NOTE_IN_DICTATION_RE)];
  if (notesSaid.length) {
    record.notes = notesSaid.map((n) => sentence(n[1])).filter(Boolean).join('\n');
    for (const n of notesSaid.reverse()) text = `${text.slice(0, n.index)} ; ${text.slice(n.index + n[0].length)}`;
  }

  const fu = findFollowUp(text);
  if (fu) {
    record.followUpDays = fu.days;
    text = text.replace(fu.match, ' ; ');
  }
  const advice = [];
  const reviewIf = text.match(REVIEW_IF_RE);
  if (reviewIf) {
    advice.push(`Review earlier if ${reviewIf[1].trim()}`);
    text = text.replace(reviewIf[0], ' ; ');
  }
  const dx = text.match(DIAGNOSIS_RE);
  if (dx) {
    record.diagnosis = sentence(dx[1]);
    text = text.replace(dx[0], ' ; ');
  } else {
    const known = text.match(KNOWN_DIAGNOSIS_RE);
    if (known) {
      record.diagnosis = /^[a-z0-9]{2,4}$/.test(known[1]) ? known[1].toUpperCase() : sentence(known[1]);
      text = text.replace(known[0], ' ; ');
    }
  }

  const mentions = findMedicationMentions(text);
  const plan = planStopsAndContinues(text, mentions);
  text = plan.text;
  const header = text.slice(0, mentions.length ? mentions[0].index : text.length);
  const h = parseHeader(header, expectName);
  record.patient = { ...h.patient, phone: record.patient.phone || '' };
  record.complaints = h.complaints;
  record.findings = h.findings;

  const leftovers = [...h.leftovers];
  const meds = mentions.map((mn, i) => {
    const segEnd = i + 1 < mentions.length ? mentions[i + 1].index : text.length;
    // "Injection Ceftriaxone …": "injection" said before the name is this medicine's, never the one before.
    const FORM_BEFORE = /\b(?:inj|injection)\.?\s*$/i;
    const seg = text.slice(mn.end, segEnd).replace(FORM_BEFORE, ' ');
    const form = FORM_BEFORE.test(text.slice(Math.max(0, mn.index - 16), mn.index)) ? ' injection ' : '';
    const { own, leftovers: extra } = splitMedicationSegment(seg);
    leftovers.push(...extra);
    return parseMedication(mn.entry, mn.spoken, form + own);
  });
  // "Amoxicillin 500 mg TDS for 5 days, no, Azithromycin 500 mg OD for 3 days": a medicine followed only by
  // a correction word is replaced by the next one, so it is dropped (never kept next to the new one).
  const replaced = new Set();
  mentions.forEach((mn, i) => {
    if (i + 1 >= mentions.length || plan.actions[i + 1]?.stop) return;
    if (REPLACED_TAIL_RE.test(text.slice(mn.end, mentions[i + 1].index))) replaced.add(i);
  });
  const stops = applyStops(meds.filter((_, i) => !replaced.has(i)), plan.actions.filter((_, i) => !replaced.has(i)));
  record.medications = mergeDuplicateMedications(stops.medications, { keepConflicts: true });
  advice.push(...stops.advice);

  for (const l of leftovers) if (ADVICE_HINT.test(l) || (ADVICE_LEAD_RE.test(l) && /\s\S/.test(l.trim()))) advice.push(sentence(adviceWords(l)).replace(/\b(bp|ors|spo2)\b/gi, (w) => w.toUpperCase()));
  record.advice = [...new Set(advice)];
  return applyUnitAssumptions(record);
}

// ---------- voice commands on the review screen ----------
// The medicine on the record that the words name. When several are named, the one said first wins
// ("paracetamol for 5 days, no, make it 3 days" is about Paracetamol).
function matchMedicationIndex(spoken, record) {
  const words = String(spoken || '').toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3);
  const meds = record.medications || [];
  const names = meds.map((m) => {
    const entry = FORMULARY.find((f) => f.name === m.drug);
    return [String(m.drug || '').toLowerCase(), ...(entry ? entry.aliases : []), String(m.spoken || '').toLowerCase(), String(m.heardAs || '').toLowerCase()];
  });
  for (const w of words) {
    for (let i = 0; i < meds.length; i++) {
      if (names[i].some((n) => n && (n === w || n.split(/[^a-z]+/).includes(w) || (w.length >= 5 && n.startsWith(w)) || closeDrugName(w, n)))) return i;
    }
  }
  return -1;
}

// Words that describe a dose or its timing: never the start of a medicine's name.
// Command verbs: never the start of a medicine's name ("add 1 more" is not a drug called Add).
const ADD_WORDS = new Set(['add', 'give', 'prescribe', 'start', 'plus', 'more', 'another', 'new']);
// Words that are never a medicine's name in a command ("all for 5 days", "start again", "start over").
const NOT_A_MEDICINE = new Set(['all', 'everything', 'both', 'same', 'again', 'over', 'them', 'these', 'those', 'each', 'every', 'rest',
  'remaining', 'other', 'others', 'medicines', 'tablets', 'whole', 'entire', 'full', 'complete', 'course', 'now', 'yes', 'no', 'sab', 'sabhi', 'anni']);
const NOT_A_MEDICINE_FILLER = new Set(['of', 'the', 'a', 'and', 'to']);
// "again", "all of them", "both tablets": no medicine named. "calcium tablets", "iron tablets" are medicines.
const notAMedicineName = (words) => words.some((w) => NOT_A_MEDICINE.has(w)) && words.every((w) => NOT_A_MEDICINE.has(w) || NOT_A_MEDICINE_FILLER.has(w));
// "all for 5 days", "all medicines for 1 week", "everything for 5 days", "sab 5 din": the duration of every medicine.
const ALL_MEDS_DURATION_RE = new RegExp(`^(?:(?:please|ok|okay|and|make|keep|give)\\s+)*(?:all|everything|both|sab|sabhi|anni)(?:\\s+(?:of\\s+)?(?:the\\s+|them\\s*)?(?:medicines?|tablets?|of them)?)?\\s+(?:for\\s+)?(\\d+(?:\\.\\d+)?)\\s*(${TIME_UNITS})\\b`);
// An allergy said as a command, as a note the allergy check reads: "allergic to sulfa", "patient is allergic to
// penicillin", "penicillin allergy", "allergies: sulfa, penicillin", "dust se allergy hai" → "Allergic to …";
// "no known drug allergies", "NKDA" → "No known drug allergies". Null when it is not an allergy.
const ALLERGY_LEAD = '(?:add\\s+)?(?:an?\\s+)?(?:(?:the\\s+)?patient\\s+(?:is|has)\\s+(?:an?\\s+)?|(?:she|he)\\s+(?:is|has)\\s+(?:an?\\s+)?|(?:known|history of|h\\/o)\\s+)?';
const ALLERGY_BEFORE_RE = new RegExp(`^${ALLERGY_LEAD}(?:allergic\\s+to|allerg(?:y|ies)\\s*(?:to|of|:|-|is|are)?)\\s*(?:to\\s+|of\\s+)?([a-z].*)$`);
const ALLERGY_AFTER_RE = new RegExp(`^${ALLERGY_LEAD}([a-z][a-z ,-]{2,40}?)\\s+(?:se\\s+)?allerg(?:y|ic|ies)(?:\\s+(?:hai|undi|he|unnadi))?$`);
const NO_ALLERGY_RE = /^(?:(?:the\s+)?patient\s+has\s+|(?:she|he)\s+has\s+)?(?:(?:no|nil)\s+(?:history\s+of\s+|h\/o\s+)?(?:known\s+)?(?:drug\s+)?allerg\w*(?:\s+known)?|nkda|(?:known\s+)?(?:drug\s+)?allerg\w*\s*(?:[:-]\s*)?(?:none|nil|no|nothing|not known|nahi|nahin|ledu)(?:\s+(?:hai|he|undi))?)$/;
export function allergyNote(text) {
  const t = String(text || '').toLowerCase().replace(/[.!?]+$/, '').trim();
  if (NO_ALLERGY_RE.test(t)) return 'No known drug allergies';
  const m = t.match(ALLERGY_BEFORE_RE) || t.match(ALLERGY_AFTER_RE);
  if (!m) return null;
  const what = m[1].trim();
  // "no drug allergies", "allergies none", "nil allergies": no allergen.
  if (/^(?:no|nil|none|nothing|not known|nahi|nahin|ledu)\b/.test(what)) return 'No known drug allergies';
  // "cetirizine for allergy", "allergy medicine cetirizine": a medicine for an allergy, not an allergen.
  if (!what || /\bfor$|^(?:medicines?|tablets?|tabs?|syrups?|drops?|creams?|injections?|treatment|it|this)\b/.test(what)) return null;
  return `Allergic to ${what}`;
}
// How the complaints are going, said after "symptoms" / "complaints": a note, not a complaint.
// Only when the status is all that was said: "persistent cough", "increased thirst", "reduced appetite" are complaints.
const COMPLAINT_STATUS_RE = /^(?:(?:are|have|has|is|got|getting|became)\s+)*(?:(?:much|slightly|a little|a bit|somewhat|partially|completely|now)\s+)*(?:improv\w*|better|resolv\w*|subsid\w*|reduc\w*|settl\w*|gone|same|no change|unchanged|worse\w*|persist\w*|continu\w*|ok|okay|fine|normal|decreas\w*|increas\w*|controlled|under control)(?:\s+(?:now|a lot|a little|a bit|slightly|much|than before|as before|since (?:the\s+)?last visit|since yesterday|with (?:the\s+)?(?:medicines?|treatment)|after (?:the\s+)?(?:medicines?|treatment)|completely|partially|well|hai|ho gaya|ho gaye))*$/;
const DETAIL_WORDS = new Set(`a an the it its this that and also then only ok okay so please take give make change set dose duration strength
  for till upto x at in on of with without before after food meal meals empty stomach morning evening night noon bedtime daily once twice thrice
  times time day days week weeks month months sos stat continue continued jari jaari od bd bid tds tid qid hs ac pc mg ml mcg tablet tablets tab
  capsule cap syrup per khane khana ke ki ka baad pehle se khali pet raat ko subah shaam dopahar din dino mein me roj roz rozana baar bar ek do teen
  char paanch hafte hafta mahine tak bhojanam tarvata taruvata mundu parakadupuna ratri udayam podduna sayantram rojuku roju rojulu rojula sarlu
  okasari rendu moodu nalugu aidu varam varalu nela vaaram`.split(/\s+/).filter(Boolean));

/**
 * The details of one medicine said on their own, without its name: "650 mg", "twice a day",
 * "after food", "khane ke baad 5 din", "రోజుకు రెండు సార్లు". Only the fields that were said are set.
 */
export function parseMedAttributes(text) {
  const m = parseMedication(null, '', ` ${normalizeText(text).toLowerCase()} `);
  const out = {};
  if (m.strength != null) { out.strength = m.strength; if (m.unit) out.unit = m.unit; }
  if (m.frequency) out.frequency = m.frequency;
  if (m.asNeeded) out.asNeeded = true;
  if (m.durationDays != null) out.durationDays = m.durationDays;
  if (m.ongoing) out.ongoing = true;
  if (m.instructions) out.instructions = m.instructions;
  return out;
}

function firstMissing(record, what) {
  return (record.medications || []).findIndex((m) => {
    if (what === 'duration') return !m.asNeeded && !m.ongoing && !(Number(m.durationDays) > 0);
    if (what === 'frequency') return !m.frequency && !m.asNeeded;
    if (what === 'strength') return (m.strength == null || m.strength === '') && !FORMULARY.find((f) => f.name === m.drug)?.noStrength;
    return false;
  });
}

// The medicine an edit applies to when the doctor names none: the first one still missing that
// detail (what the read-back just asked for); for "make it …" / "change it …", else the only or
// the last medicine.
function editTarget(record, named, what, pronoun) {
  const meds = record.medications || [];
  if (named >= 0) return named;
  const missing = firstMissing(record, what);
  if (missing >= 0) return missing;
  return pronoun && meds.length ? meds.length - 1 : -1;
}

// Whole-utterance phrases. A command such as Save only counts when nothing else is said with it,
// so "send him for chest x-ray" or "save this as a note" never saves.
const CMD_FILLER = "(?:please|pls|kindly|ok|okay|oke|now|ji|jee|doctor|doc|sir|madam|then|so|and|just|yes|yeah|haan|han|haa|ha|sari|sare|avunu|avnu|aunu|sarey|achha|accha|acha|theek hai|thik hai|ab|abhi|ippudu|fine|good|great|perfect|done|all good|looks good|looks fine|all fine|everything is fine|everything fine|it'?s fine|that'?s it|that'?s all|that is all|thank you|thanks|correct|right|alright|all right)";
const CMD_SUFFIX = '(?:karo|karein|karen|kar do|kardo|kar dijiye|kar dijie|kijiye|kijie|kariye|karna|kar|cheyyi|cheyi|chey|cheyyandi|cheyandi|cheseyi|cheseyandi|chesey|cheyyara|cheyara|do)';
const CMD_OBJ = '(?:it|this|that|the prescription|this prescription|prescription|the record|this record|record|the visit|this visit|visit|the intake|intake|ise|isko|ye|yeh|idi|dini|it all|everything|all)';
// "doctor garu", "doctor sahab": the respectful forms nurses use.
const CMD_DESK = '(?:the\\s+)?(?:nurse desk|nurse|nars|doctor|daktar|doktar|desk|reception|counter)(?:\\s+(?:garu|gaaru|gari|gaari|sahab|saab|sahib|ji))?';
const CMD_SEND_VERB = '(?:send|bhejo|bhej do|bhejdo|bhejiye|bhejein|panpandi|pampandi|panpu|pampu|pampinchandi|panpinchandi)';
const CMD_AND = '\\s+(?:and|aur|&|then)\\s+';
const SAVE_PHRASE = `(?:save|seve|saev|sev|sef|safe|confirm|conform|confirmed)(?:\\s+${CMD_OBJ})?(?:\\s+${CMD_SUFFIX})?`;
const SEND_PHRASE = `(?:${CMD_SEND_VERB}(?:\\s+${CMD_OBJ})?(?:\\s+(?:back\\s+)?(?:to|ko)\\s+${CMD_DESK})?|${CMD_DESK}\\s+(?:ko|ki|ku|ke paas|ke pas|ke paash|paas|pas|kosam|daggaraku|daggarku|daggarki|daggaraki|daggaraki|degaraku|degarki|degaraki|dagaraku|dagarki|daggara|dagara|vaddaku)\\s+${CMD_SEND_VERB})(?:\\s+${CMD_SUFFIX})?`;
const wholeUtterance = (core) => new RegExp(`^(?:${CMD_FILLER}\\s+)*(?:${core})(?:\\s+${CMD_FILLER})*$`);
const CONFIRM_RE = wholeUtterance(`${SAVE_PHRASE}(?:${CMD_AND}(?:${SEND_PHRASE}|${SAVE_PHRASE}))?|${SEND_PHRASE}`);
const PRINT_RE = wholeUtterance(`(?:(?:${SAVE_PHRASE}|${SEND_PHRASE})${CMD_AND})?print(?:\\s+${CMD_OBJ})?(?:\\s+${CMD_SUFFIX})?(?:${CMD_AND}(?:${SAVE_PHRASE}|${SEND_PHRASE}))?`);
const NOT_CONFIRM_RE = /\b(?:don'?t|do not|not|never|mat|na|nahi|nahin)\s+(?:\w+\s+)?(?:confirm|save|send|print)\b|\b(?:confirm|save|send|print)\w*\s+(?:\w+\s+)?(?:mat|nahi|nahin|vaddu|kaadu|cheyyaku|cheyyakandi)\b|\b(?:confirm|save|send|print)\w*\s+na\s+(?:karo|karein|karen|kijiye|kar|karna)\b/;
// A short "yes" to a warning the app asked the doctor to confirm.
const ACK_WORD = "(?:yes|yas|yess|yeah|haan|han|haa|avunu|avnu|avunandi|correct|that'?s correct|that is correct|correct hai|theek hai|thik hai|theek he|thik he|sahi hai|sahi he|haan ji|han ji|ha ji|ji haan|ji han|ji ha)";
const USE_SUGGESTED_RE = /^(?:(?:ok|okay)\s+)?(?:(?:use|take|give|apply|make it|change to|put)\s+(?:the\s+)?)?(?:suggested|recommended|safe|child|children's|childs|paediatric|pediatric|bachche ki|pillala)\s+(?:dose|dosage|dose wala|matra)(?:\s+(?:please|lagao|lagaiye|rakho|rakhiye|do|dijiye|karo|kar do|pettandi|pettu|ivvandi|vaadandi|vadandi))?$/;
const ACK_RE = new RegExp(`^(?:(?:ok|okay|oke)\\s+)?${ACK_WORD}(?:\\s+(?:${ACK_WORD}|ji|sir|madam|doctor|please))*$`);
const DISCARD_WORD = '(?:it|this|that|all|everything|the|whole|entire|thing|prescription|record|draft|visit|consultation|intake|entry|changes|form|ye|yeh|sab|idi|antha|anta|mottam|motham)';
const DISCARD_RE = wholeUtterance(`(?:${DISCARD_WORD}\\s+)*(?:discard|cancel|radd|vaddu)(?:\\s+${DISCARD_WORD})*(?:\\s+${CMD_SUFFIX})?`);
// "remove the last medicine", "remove last", "last wali davai hatao", "last di teeseyi".
const LAST_MED = '(?:the\\s+)?(?:last|latest|last added|recent|aakhri|akhri|akhiri|chivari|chivara)(?:\\s+(?:one|1|wala|wali|vala|vali|di|medicine|medication|drug|tablet|item|entry|davai|dawai|davaai|dawaai|mandu|mandulu|added))*';
const REMOVE_LAST_RE = wholeUtterance(`(?:remove|delete|drop|cancel)\\s+${LAST_MED}|${LAST_MED}\\s+(?:remove|delete|cancel|hatao|hata do|hatado|hata|nikalo|teeseyi|teeseyandi|teesey)(?:\\s+${CMD_SUFFIX})?`);
// Removing a medicine: verb first ("stop cetirizine", "cancel cetirizine") or, in Hindi and Telugu,
// verb last ("cetirizine hata do", "cetirizine vaddu", "cetirizine teeseyandi"). A negated verb never removes.
const REMOVE_PRE_RE = /(?<!\b(?:don'?t|do not|never|not|mat)\s+)\b(remove|delete|drop|stop|discontinue|cancel|omit|hatao|hata do|hatado|nikalo|nikal do|teeseyi|teeseyandi|teesey|band karo|band kar do|radd karo)\s+(?:the\s+)?(?:(?:tablet|tab|capsule|cap|syrup|medicine)\s+)?([a-z][a-z +-]*)/;
const REMOVE_POST_RE = new RegExp(`^(?:${CMD_FILLER}\\s+)*([a-z][a-z +-]*?)\\s+(?:(?:ko|ni|nu)\\s+)?(remove|delete|stop|cancel|discontinue|hatao|hata do|hata dijiye|hatado|hata|nikalo|nikal do|nikaal do|teeseyi|teeseyandi|teeseyyandi|teesey|teesi veyandi|tiseyandi|tisey|band karo|band kar do|band kijiye|band|vaddu|aapandi|apandi|aapeyandi|apeyandi|aapeyi|aapu|apu|radd karo|radd|mat do|mat dena)\\b(?!\\s+(?:mat|nahi|nahin|na|vaddu|kaadu|cheyyaku|cheyyakandi)\\b)`);
// "Stop X" for a medicine not on this prescription is advice ("Stop Amlodipine"), left to the dictation parser.
const STOP_VERB_RE = /^(?:stop|band karo|band kar do|band kijiye|band|vaddu|aapandi|apandi|aapeyandi|apeyandi|aapeyi|aapu|apu)$/;
// Replacing a medicine by another one: "change X to Y", "replace X with Y", "I meant Y" (Y must be a medicine name).
const SWAP_LEAD = '(?:(?:no|sorry|nahi|nahin|kaadu|kadu)[,\\s]+)?';
const SWAP_RE = new RegExp(`^${SWAP_LEAD}(?:change|replace|switch)\\s+(?:the\\s+)?(.+?)\\s+(?:to|with|into)\\s+(?:the\\s+)?([a-z][a-z +-]*)$`);
const MEANT_RE = new RegExp(`^${SWAP_LEAD}(?:i\\s+)?(?:meant|mean|said)\\s+()([a-z][a-z +-]*)$`);
const SAME_MED_RE = /^(?:it|that|this|the (?:drug|medicine|tablet))$/;
// "no, Olvance", "kaadu, Olvance": only when it sounds like a medicine on the record (a misheard name).
const NO_ALIKE_RE = /^(?:no|kaadu|kadu|nahi|nahin)[,\s]+(?:it'?s\s+|its\s+)?()([a-z][a-z +-]*)$/;

/** A command to replace one medicine on the record by another (same dose details), or null. */
function swapCommand(fromText, toText, record, { alikeOnly = false } = {}) {
  const meds = record.medications || [];
  const hits = findMedicationMentions(` ${toText} `).filter((h) => h.entry);
  if (hits.length !== 1) return null;
  const entry = hits[0].entry;
  const from = String(fromText || '').trim();
  let i = from && !SAME_MED_RE.test(from) ? matchMedicationIndex(from, record) : -1;
  if (i < 0) {
    // "change it to Olvance", "I meant Olvance": the medicine on the record that sounds like it, else the only one.
    const alike = soundAlikeFor(entry.name);
    i = alike ? meds.findIndex((x) => x.drug === alike) : -1;
    if (i < 0 && !alikeOnly && meds.length === 1 && (!from || SAME_MED_RE.test(from))) i = 0;
  }
  if (i < 0 || meds[i].drug === entry.name) return null;
  return { type: 'replaceDrug', index: i, drug: entry.name, spoken: hits[0].spoken };
}

const COMPOUND_EDIT_RE =/\b(?:add|give|start|prescribe)\b.*\b(?:and|aur|then|also|plus)\s+(?:please\s+)?(?:remove|delete|drop|stop|discontinue|cancel|omit|hatao|hata do)\b|\b(?:remove|delete|drop|stop|discontinue|cancel|omit)\b.*\b(?:and|aur|then|also|plus)\s+(?:please\s+)?(?:add|give|start|prescribe)\b/;
const CHANGE_TO_NUMBER_RE = /\b(?:change|make|set)\s+(?:the\s+)?(?:dose\s+(?:of\s+)?)?([a-z][a-z +-]*?)\s+(?:(?:to|as|into)\s+)?(\d+(?:\.\d+)?)(?![\d.-])(?:\s*([a-z]+))?/;
// Commands are short, so any correction word with two durations means the last one wins.
// Patient details said on the review screen ("age 50", "umar 45 saal", "mobile 98..."): never a medicine.
const PATIENT_DETAIL_RE = /\b(?:age|aged|umar|umr|umra|vayasu|aayu|height|mobile|phone|contact|years? old|male|female|purush|mahila|aurat|ladka|ladki)\b|\b\d{1,3}(?:\.\d)?\s*(?:years?|yrs?|saal|sal|varsham|samvatsaralu|ella|endlu|yellu|months? old)\b|\b[6-9]\d{9}\b/;
const COMMAND_CORRECTION_RE = /\b(?:no|nahi|nahin|nai|kaadu|kadu|sorry|make it|change(?: it)? to|i mean|actually|correction|scratch that)\b/i;
const EDIT_PRONOUN_RE = /\b(?:make|change|set)\s+(?:it|that|this|the dose|dose)\b/;
const TIME_UNIT_WORD_RE = new RegExp(`^(?:${TIME_UNITS})$`);
const COUNT_UNIT_WORD_RE = new RegExp(`^(?:${COUNT_UNITS})$`);
const STRENGTH_UNIT_WORD_RE = /^(?:mg|mcg|gm|g|ml|iu|units?|milligrams?|micrograms?|grams?|millilit(?:re|er)s?)$/;

// Removal said about a medicine: the index to remove, an "ask" when the medicine is not on this
// prescription, or null when the words name no medicine.
function removalCommand(words, verb, record) {
  if (/\b(?:mat|nahi|nahin|na|not|never|don'?t)\s*$/.test(words)) return null; // "cetirizine ko mat hatao"
  const i = matchMedicationIndex(words, record);
  if (i >= 0) return { type: 'removeMed', index: i };
  const mention = findMedicationMentions(words).find((x) => x.entry);
  if (mention && !STOP_VERB_RE.test(verb)) return { type: 'unknown', ask: `${mention.entry.name} is not on this prescription.` };
  return null;
}

// "add phone number 98…", "add age 45", "update weight 60 kg": a patient detail or vital, never a medicine called "Phone".
const ADD_DETAIL_RE = /^((?:(?:please|ok|okay|and|also)\s+)*)(?:add|put|write|enter|update|set|change)\s+(?:the\s+)?(?:patient'?s?\s+)?(?=(?:phone|mobile|contact|cell|whatsapp|age|name|naam|weight|bp|blood pressure|pulse|temperature|temp|sugar|blood sugar|spo2|oxygen|vitals?|height|sex|gender)\b)/;

export function parseCommand(rawText, record) {
  const t = normalizeText(rawText).toLowerCase().replace(ADD_DETAIL_RE, '$1');
  if (!t) return { type: 'unknown' };
  const bare = t.replace(/[.,!?;:"()]+/g, ' ').replace(/\s+/g, ' ').trim();
  const meds = record.medications || [];
  // "name is Ravi Kumar", "patient name Ravi Kumar": correct the name.
  const nm = t.match(/^(?:the\s+)?(?:patient(?:'s)?\s+)?(?:name|naam|peru)\s+(?:is\s+|hai\s+)?([a-z][a-z .'-]{1,40}?)(?:\s+(?:hai|garu|ji))?$/);
  if (nm) return { type: 'setName', name: nm[1].replace(/\b[a-z]/g, (c) => c.toUpperCase()).trim() };
  // "clear" (the latest medicine), "clear phone", "clear advice", "phone number clear karo": undo what was heard wrong.
  const cleared = clearCommand(bare, record);
  if (cleared) return cleared;
  // "advice come fasting for the blood test", "सलाह …", "సలహా …": always advice, whatever it says.
  // Server speech writes "Advice, drink plenty of water." and "Advise him to rest."; "Advice." alone (said before a
  // pause) opens the Advice microphone for the words that follow.
  const adv = t.match(/^(?:(?:give|add)\s+)?(?:advice|advise[sd]?|salaha|salah|suggestion)\s*(?:is|that|[:,.;-])?\s+(.+)$/);
  if (adv && adviceWords(t)) return { type: 'advice', text: adviceWords(t) };
  if (/^(?:(?:give|add)\s+)?(?:advice|advise|salaha|salah)\s*[.:,]?$/.test(t)) return { type: 'advice', text: '' };
  // A note for the record: "note patient is a smoker", "nurse notes …", "ClinVox, note …", "नोट ...".
  // Checked first so its text is not read as a command.
  let m = t.match(NOTE_COMMAND_RE);
  if (m) return { type: 'note', text: m[1].trim() };
  // An allergy said on the review screen ("patient is allergic to sulfa", "penicillin allergy", "no known drug
  // allergies") goes to the notes, which the allergy check reads; otherwise it was "not understood" and lost.
  const allergy = allergyNote(t);
  if (allergy) return { type: 'note', text: allergy, allergy: true };
  // "add complaint shoulder and neck stiffness", "complaint …", "c/o …", "symptom …", "takleef …": a complaint, in its words.
  m = t.match(COMPLAINT_COMMAND_RE);
  // "symptoms improved", "complaints persist": how the complaints are going is a note, not a complaint called "Improved".
  if (m && COMPLAINT_STATUS_RE.test(m[1].trim())) return { type: 'note', text: t };
  if (m) return { type: 'addComplaint', text: m[1].trim() };
  // "all for 5 days", "all medicines for 5 days", "everything for 5 days": every medicine, never one called "All".
  m = t.match(ALL_MEDS_DURATION_RE);
  if (m) {
    const days = Math.round(Number(m[1]) * unitToDays(m[2]));
    if (days > 0 && (record?.medications || []).length) return { type: 'setDuration', index: -1, days, all: true };
  }
  // "remove pulse", "delete the BP reading", "BP hatao": take that vital off the record (to say it again).
  m = t.match(REMOVE_VITAL_RE) || t.match(REMOVE_VITAL_AFTER_RE);
  if (m) { const v = VITAL_NAMES.find(([, re]) => re.test(m[1].trim())); if (v) return { type: 'removeFinding', label: v[0] }; }
  // "don't confirm", "do not save", "confirm mat karo", "confirm nahi", "confirm vaddu": never a confirm.
  if (NOT_CONFIRM_RE.test(t)) return { type: 'notConfirm' };
  // "yes", "haan ji", "avunu", "correct": the doctor confirms the warnings the app asked about.
  if (ACK_RE.test(bare)) return { type: 'acknowledge' };
  // "use suggested dose", "child dose lagao", "suggested dose pettandi": take the child dose the safety check offered.
  if (USE_SUGGESTED_RE.test(bare)) return { type: 'useSuggested' };
  // "save and print", "print": save, then print the prescription. "Save", "confirm", "send to nurse": save.
  if (PRINT_RE.test(bare)) return { type: 'confirm', print: true };
  if (CONFIRM_RE.test(bare)) return { type: 'confirm' };
  // "Add Ibuprofen 400 mg TDS for 3 days and stop Amlodipine": two changes in one sentence. Doing only one of
  // them silently would be wrong, so ask for one change at a time.
  if (COMPOUND_EDIT_RE.test(t)) return { type: 'unknown', ask: 'Please say one change at a time.' };
  if (REMOVE_LAST_RE.test(bare)) return meds.length ? { type: 'removeMed', index: meds.length - 1 } : { type: 'unknown' };
  // Repeat the medicines from the patient's last prescription.
  if (/\b(?:same as (?:last time|before|last visit)|repeat (?:the )?(?:last |previous |old )?(?:prescription|medicines?)|continue (?:all |the )?(?:previous|old|last|same) (?:medicines?|prescription)|(?:last|same) (?:davai|davaiyan|davaiyaan|dawai|dawaiyan|mandulu|medicines?)|last time (?:vali|wali|vali davai|wali dawai))\b/.test(t)) {
    return { type: 'repeatLast' };
  }
  // "change Oleanz to Olvance", "replace it with Olvance", "no, I meant Olvance": the wrong medicine was heard
  // (often a sound-alike). Swap the medicine and keep its dose, timing and duration.
  const swap = t.match(SWAP_RE) || t.match(MEANT_RE);
  if (swap) {
    const r = swapCommand(swap[1] || '', swap[2], record);
    if (r) return r;
  }
  const noAlike = bare.match(NO_ALIKE_RE);
  if (noAlike) {
    const r = swapCommand('', noAlike[2], record, { alikeOnly: true });
    if (r) return r;
  }
  // Removing one medicine is checked before Discard, so "cancel cetirizine" never discards the visit.
  m = t.match(REMOVE_PRE_RE);
  const stopAfter = m && /^(?:stop|discontinue|band karo|band kar do)$/.test(m[1]) && t.match(new RegExp(`\\b(?:after|in|till|until)\\s+(\\d+(?:\\.\\d+)?)\\s*(${TIME_UNITS})\\b`));
  if (stopAfter) {
    const i = matchMedicationIndex(m[2], record);
    if (i >= 0) return { type: 'setDuration', index: i, days: Math.round(Number(stopAfter[1]) * unitToDays(stopAfter[2])) };
  }
  if (m) {
    const r = removalCommand(m[2], m[1], record);
    if (r) return r;
  }
  // Hindi / Telugu put the verb last: "amoxicillin hatao", "amoxicillin teeseyi", "cetirizine vaddu".
  m = bare.match(REMOVE_POST_RE);
  if (m) {
    const r = removalCommand(m[1], m[2], record);
    if (r) return r;
  }
  if (DISCARD_RE.test(bare) || (/\bdiscard\b/.test(t) && !findMedicationMentions(t).length)) return { type: 'discard' };
  if (/\b(?:(?:read|reed|red)(?: it)? back|read again|repeat|phir se|malli)\b/.test(t)) return { type: 'readback' };

  // "add medicine", "add one more medicine", "dawai add karo": no medicine named yet, so ask for it.
  if (/^(?:(?:please|ok|okay|and|also|then)\s+)*(?:(?:also\s+)?(?:add|give|prescribe)|new|another|(?:1|one) more)(?:\s+(?:1 more|one more|another|a|an|the|new|other|tablet|tablets|tab|capsule|cap|syrup|medicine|medicines|medication|drug|dawai|dawa|davai|mandu|mandulu|karo|kar do|kijiye|cheyyi|cheyyandi|cheyandi|please))*$/.test(t)
    && /\b(?:add|give|prescribe|medicine|medicines|medication|drug|dawai|dawa|davai|mandu|mandulu|tablet|more)\b/.test(t)
    || /^(?:(?:ek|1|one|aur|inko|oka|inkoka|another)\s+)*(?:dawai|dawa|davai|medicine|tablet|mandu|mandulu|goli)\s+(?:aur\s+)?(?:add|likho|likh do|do|dijiye|rasandi|rayandi|ivvandi)(?:\s+(?:karo|kar do|kijiye|karein|cheyyi|cheyyandi|cheyandi))?$/.test(t)) {
    return { type: 'unknown', ask: 'Which medicine? Say the name, strength, how often and for how many days.' };
  }
  // Hindi / Telugu put "add karo / add cheyyandi" after the name, sometimes before the details:
  // "cetirizine add cheyyandi 10 mg night 5 days" is "add cetirizine 10 mg night 5 days".
  const midAdd = t.match(/^(.+?)\s+(?:also\s+)?add\s+(?:karo|karein|kar do|kijiye|cheyyi|cheyyandi|cheyandi)\s+(.+)$/);
  if (midAdd && parseTranscript(midAdd[1]).medications.length) {
    const r = parseCommand(`add ${midAdd[1]} ${midAdd[2]}`, record);
    if (r.type === 'addMeds') return r;
  }
  const ADD_VERB = /^(?:(?:please|ok|okay|and|also|then)\s+)*(?:add|also add|give|also give|start|prescribe|plus|(?:one|1) more(?: medicine)?|new medicine)\s+(?:(?:one more|1 more|another|a|the|tablet|tab|capsule|cap|syrup|medicine)\s+)*(.+)$/;
  for (const re of [ADD_VERB, /^(.+?)\s+(?:add|also add)\s*(?:karo|karein|kar do|kijiye|cheyyi|cheyyandi|cheyandi)?$/]) {
    m = t.match(re);
    if (!m) continue;
    const parsed = parseTranscript(m[1]);
    if (parsed.medications.length) return { type: 'addMeds', meds: parsed.medications };
    // "add temperature 101", "add BP 130 by 80": a vital, never a medicine called "Temperature".
    const said = parseTranscript(m[1], { expectName: false });
    if (said.findings.length || said.complaints.length) return { type: 'unknown' };
    // Not in the drug list ("vitamin c 500 mg", "shelcal 500", "b complex"): the words before the
    // dose or timing are the medicine's name. The review screen flags anything still missing.
    const named = m[1].match(/^([a-z][a-z0-9 +-]*?)(?=\s+\d|\s+(?:once|twice|thrice|daily|weekly|at night|at bedtime|in the morning|morning|night|sos|as needed|for|before|after|od|bd|tds|tid|qid|hs|\d+-\d+-\d+)\b|$)/);
    const name = named && named[1].trim();
    if (name && name.length >= 2 && !/^(?:it|this|that|dose|medicine|tablet|days?)$/.test(name) && !notAMedicineName(name.split(/\s+/))) {
      return { type: 'addMeds', meds: [applyUnitAssumptions({ medications: [parseMedication(null, name, m[1].slice(named[1].length))] }).medications[0]] };
    }
  }
  const fu = findFollowUp(t);
  if (fu) return { type: 'followUp', days: fu.days };

  // Durations said in the command; after a self-correction ("5 days, no, make it 3 days") the last one wins.
  const durations = [...t.matchAll(DURATION_RE_G)];
  const duration = durations.length ? durations[durations.length > 1 && COMMAND_CORRECTION_RE.test(t) ? durations.length - 1 : 0] : null;
  const durationDays = duration ? Math.round(Number(duration[1]) * unitToDays(duration[2])) : null;

  // A medicine already on the record, said again with new details: "paracetamol 500 mg twice daily for 5 days".
  const restated = parseTranscript(t);
  if (restated.medications.length === 1 && !/\b(?:add|give|start|prescribe|change|make|set)\b/.test(t)) {
    const nm = restated.medications[0];
    const i = matchMedicationIndex(nm.spoken || nm.drug, record);
    const has = nm.strength != null || nm.frequency || nm.durationDays != null || nm.asNeeded || nm.ongoing || nm.instructions;
    if (i >= 0 && has && (nm.strength != null || [nm.frequency, nm.durationDays, nm.instructions].filter((x) => x != null && x !== '').length > 1)) {
      if (nm.durationDays != null && durationDays != null) nm.durationDays = durationDays;
      return { type: 'updateMed', index: i, med: nm };
    }
  }

  const named = matchMedicationIndex(t, record);
  const pronoun = EDIT_PRONOUN_RE.test(t);
  // "change X to N …", "make it N …": the word after the number decides. Days/weeks are a duration and
  // "times"/"baar" a frequency (both handled below); mg/ml/units are a strength. A bare number is a
  // strength only when it is one of the medicine's usual strengths; otherwise ask, and change nothing.
  m = t.match(CHANGE_TO_NUMBER_RE);
  if (m && !TIME_UNIT_WORD_RE.test(m[3] || '') && !COUNT_UNIT_WORD_RE.test(m[3] || '')) {
    let i = matchMedicationIndex(m[1], record);
    if (i < 0 && /^(?:it|dose|that|this)$/.test(m[1].trim())) i = editTarget(record, named, 'strength', true);
    if (i >= 0) {
      const value = Number(m[2]);
      if (STRENGTH_UNIT_WORD_RE.test(m[3] || '')) return { type: 'setStrength', index: i, value, unit: normalizeUnit(m[3]) };
      const entry = FORMULARY.find((f) => f.name === meds[i].drug);
      if (entry && !entry.noStrength && entry.strengths.includes(value)) return { type: 'setStrength', index: i, value, unit: '' };
      return { type: 'unknown', ask: `${meds[i].drug} ${value}: did you mean ${value} milligrams or ${value} days? Please say it with the unit.` };
    }
  }

  const freqRule = FREQ_RULES.find((r) => r.re.test(t));
  // Vitals, complaints, a diagnosis or advice said on their own ("pulse 96", "BP 120 by 80", "cough for 3 days")
  // are not medicine details: leave them to the app, which reads them like dictation.
  const clinical = parseTranscript(t, { expectName: false });
  if (named < 0 && !clinical.medications.length && (clinical.findings.length || clinical.complaints.length || clinical.diagnosis || clinical.advice.length
    || PATIENT_DETAIL_RE.test(t))) {
    return { type: 'unknown' };
  }
  // Several details of one medicine at once ("650 mg twice a day after food", "khane ke baad 5 din").
  const attrs = parseMedAttributes(t);
  if (attrs.durationDays != null && durationDays != null) attrs.durationDays = durationDays; // a spoken correction wins
  const said = Object.keys(attrs).filter((k) => k !== 'unit');
  if (named < 0 && !pronoun) {
    // A medicine that is not on the record yet, said with its details: add it (unknown names are flagged by the gate).
    const fresh = clinical.medications.filter((x) => matchMedicationIndex(x.spoken || x.drug, record) < 0);
    if (fresh.length) return { type: 'addMeds', meds: fresh };
    // A name the drug list does not know ("shelcal 500 once daily"): the leading words before the details.
    const lead = [];
    for (const w of t.split(/\s+/)) { if (lead.length >= 3 || !/^[a-z][a-z-]{1,}$/.test(w) || DETAIL_WORDS.has(w) || ADD_WORDS.has(w)) break; lead.push(w); }
    if (lead.length && lead.join('').length >= 3 && said.length && !notAMedicineName(lead)) {
      const med = parseMedication(null, lead.join(' '), t.slice(lead.join(' ').length));
      return { type: 'addMeds', meds: [applyUnitAssumptions({ medications: [med] }).medications[0]] };
    }
  }
  const single = said.length === 1 && (said[0] === 'durationDays' || said[0] === 'frequency' || said[0] === 'asNeeded');
  if (said.length > 1 || (said.length && !single)) {
    // A strength is only changed this way when a unit was said ("650 mg"); "for 5 days" never becomes 5 mg.
    if (attrs.strength != null && !attrs.unit) return { type: 'unknown', ask: 'Please say the strength with its unit, for example 500 milligrams.' };
    const i = named >= 0 ? named : (pronoun ? editTarget(record, named, 'strength', true) : -1);
    return { type: 'setAttrs', index: i, attrs };
  }
  if (duration) {
    const i = editTarget(record, named, 'duration', pronoun);
    if (i >= 0) return { type: 'setDuration', index: i, days: durationDays };
    if (named < 0 && meds.length) return { type: 'setDuration', index: -1, days: durationDays, implicit: true };
  }
  if (freqRule) {
    const i = editTarget(record, named, 'frequency', pronoun);
    if (i >= 0) return { type: 'setFrequency', index: i, frequency: freqRule.out.frequency || 'as needed (SOS)', asNeeded: !!freqRule.out.asNeeded };
    if (named < 0 && meds.length) return { type: 'setFrequency', index: -1, frequency: freqRule.out.frequency || 'as needed (SOS)', asNeeded: !!freqRule.out.asNeeded, implicit: true };
  }
  if (ONGOING_RE.test(t) && named >= 0) return { type: 'setOngoing', index: named };
  return { type: 'unknown' };
}

// ---------- hands-free mode: wake phrases and the end of a dictation ----------
// "ClinVox" and the ways speech recognition tends to hear it: "clin vox", "clinvoks", "klinvox", "clean vox",
// "clinic vox", "clean box", "clinbox", and the romanized Devanagari / Telugu forms ("klinavoks", "klinvaks").
// Chrome also hears it as "Clinton box", "clint fox", "clean fox", "clean books", "Glenn vox" and "Kleenex".
// Indian speakers often say v as w ("clin wox", "clean works", "clean walks") and add a vowel ("kilinvox").
// Also heard: the singular "clean walk", "clean work", "clean book", "clinvok"; "Klein box" / "Kline box";
// an l or r after the v ("clean blocks", "clean flux"); and u for the o ("clean bucks", "clin vux").
const CLINVOX_WORD = '(?:(?:c|k|g)(?:i|a)?l(?:i|ee|ea|e|ei)nn?(?:ic|a|i|e|ton|t)?\\s?(?:v|b|f|w)(?:l|r)?(?:o|a|aa|oo|u)(?:x|ks|cks|cs|kes|xes|rks|lks|rx|s|k|ck|lk|rk)|kleenex|klenex|cleanex|kleenx)';
// "Sarvam" is a second wake word: it does what "ClinVox" does, and asks for Sarvam's speech for what follows
// (parseWake returns wakeWord: 'sarvam'). As Chrome writes it: "Sarvam", "sarwam", "survam", "sarvan", "shar vam";
// Devanagari सर्वम / Telugu సర్వం romanize to "sarvam" (సర్వమ → "sarvama", सरवम → "saravam").
const SARVAM_WORD = '(?:sh?(?:a|aa|u|e)r\\s?a?(?:v|w|b)(?:a|aa|u|o)(?:m|n)(?:a|m)?)';
const WAKE_WORD = `(?:${CLINVOX_WORD}|${SARVAM_WORD})`;
const WAKE_LEAD = '(?:(?:hey|hi|hello|ok|okay|he)\\s+)?'; // "he" is हे (hey) as Devanagari romanizes
const WAKE_RE = new RegExp(`^${WAKE_LEAD}${WAKE_WORD}(?![a-z])\\s*`);
const SARVAM_WAKE_RE = new RegExp(`^${WAKE_LEAD}${SARVAM_WORD}(?![a-z])`);
// A note said on the review screen: "note …", "nurse notes …", "add a note …", "add to the notes …", "write a
// note …", "note down …", also after the wake word ("ClinVox, note …"): in hands-free the command microphone is
// already open, but people still say "ClinVox" first.
const NOTE_COMMAND_LEAD = `(?:(?:hey|hi|hello|ok|okay)\\s+)?(?:${WAKE_WORD}(?![a-z])[\\s,.:!-]*)?(?:(?:please|pls)\\s+)?(?:(?:add|write|put|make|take)\\s+(?:(?:a|an)\\s+)?(?:(?:to|in|into)\\s+(?:the\\s+)?)?)?(?:a\\s+)?${NOTE_LABEL}(?:\\s+(?:down|that))?\\s*[:,.-]?`;
const NOTE_COMMAND_RE = new RegExp(`^${NOTE_COMMAND_LEAD}\\s+(.+)$`);
const NOTE_LEAD_ONLY_RE = new RegExp(`^${NOTE_COMMAND_LEAD}$`);
// Vitals by the start of their line on the form ("BP 130/80 mmHg", "Pulse 92/min", "Blood sugar 140 mg/dL").
const VITAL_NAMES = [['BP', /^(?:bp|blood pressure)$/], ['Pulse', /^(?:pulse(?: rate)?|heart rate)$/], ['Temperature', /^(?:temp|temperature)$/],
  ['SpO2', /^(?:spo2|sp o2|oxygen(?: saturation)?|saturation)$/], ['Weight', /^(?:weight|wt)$/], ['Blood sugar', /^(?:sugar|blood sugar|rbs|fbs|glucose)$/],
  ['RR', /^(?:rr|respiratory rate|breathing rate)$/], ['Height', /^(?:height|ht)$/]];
const REMOVE_VITAL_RE = new RegExp(`^(?:(?:hey|hi|ok|okay)\\s+)?(?:${WAKE_WORD}(?![a-z])[\\s,.:!-]*)?(?:(?:please|ok|okay)\\s+)?(?:remove|delete|clear|erase|cancel|drop)\\s+(?:the\\s+)?([a-z0-9 ]+?)(?:\\s+(?:reading|value|entry))?(?:\\s+please)?$`);
const COMPLAINT_COMMAND_RE = new RegExp(`^(?:(?:hey|hi|ok|okay)\\s+)?(?:${WAKE_WORD}(?![a-z])[\\s,.:!-]*)?(?:(?:please|ok|okay|and|also)\\s+)*(?:(?:add|new|another|one more|write|put)\\s+(?:(?:a|an|one more|another|new)\\s+)?(?:(?:to|in)\\s+(?:the\\s+)?)?)?(?:chief\\s+)?(?:complaints?|symptoms?|c\\/o|c o|complains? of|complaining of|presenting complaint|takleef|taklif|samasya|ibbandi)\\s*(?:is|are|of|:|-|hai)?\\s+(.+)$`);
const REMOVE_VITAL_AFTER_RE = /^([a-z0-9 ]+?)\s+(?:hatao|hata do|hatado|hata dijiye|nikalo|teeseyi|teeseyandi|teesey|teesei|tisey|tiseyandi)$/;

// ---------- "clear": take back what was heard wrong ----------
// "clear", "clear it", "clear last one", "clear karo": the latest medicine added. "clear phone", "clear advice",
// "mobile number clear cheyyandi": that field, to say it again. "clear Dolo": that medicine.
const CLEAR_VERB = '(?:clear|kliyar|kliar|klear|clean|erase|wipe|delete|remove|mita do|mitao|mita|khali karo|hatao|hata do|hatado|teeseyi|teeseyandi|teeseyyandi|teesey|tisey|tiseyandi)';
const CLEAR_FIELDS = [
  ['name', /^(?:patient(?:'s)?\s+)?(?:name|naam|peru)$/],
  ['age', /^(?:patient(?:'s)?\s+)?(?:age|umar|umr|umra|vayasu|vayassu)$/],
  ['sex', /^(?:sex|gender|male female|ling)$/],
  ['phone', /^(?:(?:the\s+)?(?:patient(?:'s)?\s+)?(?:phone|mobile|cell|contact|whatsapp)(?:\s+(?:number|no|nambar|numbar))?|number|nambar|numbar|phone no)$/],
  ['complaints', /^(?:(?:all|the)\s+)?(?:complaints?|symptoms?|takleef|taklif|samasya|ibbandi)$/],
  ['diagnosis', /^(?:the\s+)?(?:diagnosis|diagnoses|dx|nidan|rogam)$/],
  ['advice', /^(?:(?:all|the)\s+)?(?:advice|advices|salah|salaha|suggestions?)$/],
  ['followUp', /^(?:the\s+)?(?:follow ?up|review|review date|next visit|followup)$/],
  ['notes', /^(?:(?:all|the)\s+)?(?:notes?|nurse notes?|doctor notes?|remarks?)$/],
  ['findings', /^(?:(?:all|the)\s+)?(?:vitals?|findings?|readings?|all vitals)$/],
  ['allergies', /^(?:(?:all|the)\s+)?(?:allergy|allergies|allergy notes?)$/],
  ['medications', /^(?:all|all the|every)\s+(?:medicines?|medications?|drugs?|tablets?|dawai|davai|dawaiyan|davaiyan|mandulu)$/],
];
const CLEAR_LAST_WORDS = '(?:it|that|this|last|the last|latest|the latest|last one|the last one|last 1|last added|last medicine|the last medicine|latest medicine|the latest medicine|medicine|the medicine|that medicine|last tablet|tablet|last drug|drug|one|last entry|previous|previous one|the previous one|aakhri|akhri|aakhri wali|last wali|last wala|chivari|chivaridi)';
const CLEAR_BARE_RE = new RegExp(`^(?:${CMD_FILLER}\\s+)*(?:(?:clear|kliyar|kliar|klear|clean|erase|wipe)(?:\\s+${CLEAR_LAST_WORDS})?|${CLEAR_LAST_WORDS}\\s+(?:clear|kliyar|kliar|klear))(?:\\s+${CMD_SUFFIX})?(?:\\s+${CMD_FILLER})*$`);
const CLEAR_PRE_RE = new RegExp(`^(?:${CMD_FILLER}\\s+)*${CLEAR_VERB}\\s+(?:the\\s+)?(.+?)(?:\\s+(?:please|${CMD_SUFFIX}))?$`);
const CLEAR_POST_RE = new RegExp(`^(?:${CMD_FILLER}\\s+)*(.+?)\\s+(?:(?:ko|ni|nu)\\s+)?${CLEAR_VERB}(?:\\s+${CMD_SUFFIX})?(?:\\s+please)?$`);

function clearCommand(bare, record) {
  const meds = record?.medications || [];
  if (CLEAR_BARE_RE.test(bare)) {
    if (meds.length) return { type: 'removeMed', index: meds.length - 1, cleared: true };
    return { type: 'unknown', ask: 'What should I clear? Say, for example, clear phone, clear age or clear advice.' };
  }
  const m = bare.match(CLEAR_PRE_RE) || bare.match(CLEAR_POST_RE);
  if (!m) return null;
  const what = m[1].trim();
  // "remove phone and add …": two changes in one breath are asked about below, one at a time.
  if (/\b(?:and|aur|mariyu|then|phir)\b|,/.test(what)) return null;
  // Only "clear" (not "remove", "hatao") takes back a medicine here; the removal commands below handle the rest.
  const saysClear = /\b(?:clear|kliyar|kliar|klear|clean|erase|wipe)\b/.test(bare);
  // "clear everything", "clear all": too much to take back on one word.
  if (saysClear && /^(?:all|everything|the whole thing|full|sab|sab kuch|anni|antha)$/.test(what)) {
    return { type: 'unknown', ask: 'Say Discard to start again, or clear one thing, for example clear phone or clear the last medicine.' };
  }
  const field = CLEAR_FIELDS.find(([, re]) => re.test(what));
  if (field) return { type: 'clearField', field: field[0] };
  // "clear Dolo": that medicine. (A vital, "clear BP", is handled by the vital removal below.)
  if (saysClear && !/\b(?:mat|nahi|nahin|not|never|don'?t)\b/.test(what)) {
    const i = matchMedicationIndex(what, record);
    if (i >= 0) return { type: 'removeMed', index: i, cleared: true };
  }
  return null; // anything else ("clear Dolo") or a vital ("clear BP") is handled by the removal commands below
}

/**
 * The words of a spoken note after its label, in the script they were said in:
 * "ClinVox, nurse notes: allergic to penicillin" → "allergic to penicillin", "नोट्स पेनिसिलिन से एलर्जी" → "पेनिसिलिन से एलर्जी".
 */
export function noteWords(raw) {
  const words = String(raw || '').trim().split(/\s+/);
  let lead = 0;
  for (let k = 1; k < words.length && k <= 8; k++) {
    if (NOTE_LEAD_ONLY_RE.test(normalizeText(words.slice(0, k).join(' ')).toLowerCase().trim())) lead = k;
  }
  return words.slice(lead).join(' ');
}
const WAKE_LEAD_FILLER_RE = /^(?:please|pls|plz|kindly|ok|okay|ji)(?:\s+|$)/;
const WAKE_TAIL_FILLER_RE = /(?:^|\s+)(?:please|pls|plz|ji|now|sir|madam|thanks|thank you|garu|andi)$/;
const NEW_WORD = '(?:a\\s+)?(?:new|naya|nayi|nya|kotha|kotta|kottha|nyu)';
// Nurse desk: print the prescription and hand it over (English, Hindi and Telugu, as romanized).
const NURSE_PRINT = '(?:print|prent)(?: (?:it|this|the prescription|prescription|next|the next one))?';
const NURSE_VERB = '(?:karo|kar do|kardo|karein|kijiye|kar dijiye|cheyandi|cheyyandi|cheyi|chey|cheyyi|please)';
const NURSE_HANDOVER = '(?:(?:hand|haind|hyand|hend|hyaand)\\s?(?:over|ovar|owar|ovar)(?:ed)?|handed over|handover|give (?:it )?to (?:the )?patient|given to (?:the )?patient|(?:patient ko |unko |inko )?de (?:do|diya|diye|dijiye|dena)|diya|ivvandi|ichcheyandi|ichheyandi|ichcheshanu|ichchesanu|ichesanu|ichchanu|ichanu|ichcheyi)';
// Nurse: "explain", "explain in Hindi", "patient ko hindi mein samjhao", "telugu lo cheppandi", "mandulu vivarinchandi":
// play the talking prescription aloud. Any order of these words, as long as one of them is an explain verb.
// "ekspleyin" (Telugu script) and "eksaplen" / "eksplen" (Devanagari) are "explain" as the app romanizes them.
const EXPLAIN_VERB = new Set(['explain', 'eksplain', 'iksplain', 'explane', 'ekspleyin', 'eksplein', 'eksaplen', 'eksplen', 'iksplen', 'samjhao', 'samjhaao', 'samjhaiye', 'samjhayiye', 'samjha', 'samjhana', 'samjhado', 'samajhao', 'samajhaie', 'samajhaiye', 'samajha', 'samajhaao', 'samajhado',
  'batao', 'bataiye', 'sunao', 'sunaiye', 'suna', 'cheppandi', 'chepandi', 'cheppu', 'vivarinchandi', 'vivarinchu', 'vinipinchandi', 'vinipinchu', 'read', 'play']);
const EXPLAIN_LANG = { hindi: 'hi', hindee: 'hi', telugu: 'te', telugulo: 'te', telgu: 'te', english: 'en', inglish: 'en', angrezi: 'en', angreji: 'en' };
const EXPLAIN_FILLER = new Set(['patient', 'patients', 'ko', 'ki', 'ke', 'unko', 'inko', 'unhe', 'inhe', 'it', 'the', 'this', 'medicines', 'medicine', 'prescription', 'dawai', 'dawaiyan', 'davai', 'dawa',
  'mandulu', 'mandula', 'gurinchi', 'in', 'mein', 'me', 'mai', 'main', 'lo', 'to', 'him', 'her', 'them', 'out', 'aloud', 'loud', 'again', 'phir', 'se', 'malli', 'please', 'do', 'dijiye', 'dijie', 'de', 'karo', 'kar', 'kardo',
  'cheyandi', 'cheyyandi', 'and', 'language', 'bhasha', 'bhasa', 'basha', 'bashalo', 'how', 'to', 'take', 'lena', 'hai', 'ela', 'vesukovalo', 'cheyi', 'ji', 'garu', 'andi',
  'di', 'd']); // "the" as Telugu (ది) and Devanagari (द) script romanize
function explainCommand(rest) {
  const words = rest.split(' ').filter(Boolean);
  if (!words.some((w) => EXPLAIN_VERB.has(w))) return null;
  if (words.includes('read') && !words.some((w) => ['out', 'aloud', 'loud'].includes(w))) return null; // "read" alone is a read-back
  if (!words.every((w) => EXPLAIN_VERB.has(w) || EXPLAIN_FILLER.has(w) || EXPLAIN_LANG[w])) return null;
  const lang = words.map((w) => EXPLAIN_LANG[w]).find(Boolean);
  return lang ? { lang } : {};
}

const WAKE_INTENTS = [
  // "ClinVox, use Sarvam" / "ClinVox, use browser": which speech engine the microphones listen with.
  { intent: 'useSarvam', roles: ['doctor', 'nurse', null], re: /^(?:use|switch to|switch|change to|listen with|go to)\s+(?:sh?(?:a|aa|u|e)r\s?a?(?:v|w|b)(?:a|aa|u|o)(?:m|n)(?:a|m)?)(?: (?:speech|voice|mode))?$/ },
  { intent: 'useBrowser', roles: ['doctor', 'nurse', null], re: /^(?:use|switch to|switch|change to|listen with|go to)\s+(?:the\s+)?(?:browser|chrome|normal|google|default)(?: (?:speech|voice|mode))?$/ },
  { intent: 'off', roles: ['doctor', 'nurse', null], re: /^(?:(?:stop|stap) (?:listening|lisaning|lijaning)|(?:turn|switch) off hands ?free(?: mode)?|(?:hands|hainds|hyands) ?(?:free|phri)(?: mode)? (?:off|oph|aph|band karo|band|aapandi|apandi))$/ },
  { intent: 'next', roles: ['doctor'], re: /^(?:call (?:the )?)?(?:next|nekst|neks|nexs|naxt|max(?= patients?\b)|agla|agala|agle|aglaa)(?: (?:patient|patients|pesent|pashent|mareez|mariz|marij|one|person|token))?(?: (?:ko )?(?:pilavandi|pilavu|piluvu|pilu|bulao|bulaiye|bulaao|bhejo|bhejiye|lao|laiye|randi|call karo))?$/ },
  { intent: 'walkin', roles: ['doctor'], re: new RegExp(`^(?:${NEW_WORD} (?:patient|consultation|consult|walk ?in)|(?:walk ?in|vok in|vak in)(?: patient| consultation)?|start (?:a )?new consultation)$`) },
  { intent: 'intake', roles: ['nurse'], re: new RegExp(`^${NEW_WORD} (?:patient(?: intake)?|intake|registration|entry)$`) },
  // "print and hand over", "print karo aur hand over karo", "print karke de do", "print chesi ivvandi / hand over cheyandi"
  { intent: 'printHandover', roles: ['nurse'], re: new RegExp(`^${NURSE_PRINT}(?: ${NURSE_VERB})?(?: (?:and|aur|then|phir|karke|karake|kar ke|chesi|mariyu|and then))? ${NURSE_HANDOVER}(?: ${NURSE_VERB})?$`) },
  // "hand over", "handed over", "patient ko de diya", "ichcheshanu": the prescription was given to the patient
  { intent: 'handover', roles: ['nurse'], re: new RegExp(`^(?:mark (?:it |as )?|it is |its )?${NURSE_HANDOVER}(?: ${NURSE_VERB})?$`) },
  // With a language ("hindi mein samjhao", "telugu lo cheppandi") or the plain verbs; the broader English forms follow.
  { intent: 'explain', roles: ['doctor', 'nurse'], re: { test: (rest) => Boolean(explainCommand(rest)) } },
  { intent: 'print', roles: ['nurse'], re: /^print(?: (?:next|nekst|the next one|next one|it|prescription|the prescription|next prescription|karo|kar do|cheyyandi|cheyi))?$/ },
  // "explain to the patient", "patient ko samjhao", "patient ki cheppandi": read the prescription to the patient
  { intent: 'explain', roles: ['doctor', 'nurse'], re: /^(?:explain(?: it| this| the prescription| the medicines?)?(?: to (?:the )?(?:patient|pesent))?|(?:read|tell|say)(?: it)?(?: out)? to (?:the )?(?:patient|pesent)|tell (?:the )?(?:patient|pesent)|(?:patient|pesent|mareez|mariz|marij|rogi)(?: ko)? (?:samjhao|samjhaiye|samjha do|samjhaao|samjhaye|batao|bataiye|bata do)|(?:patient|pesent|rogi)(?: ki| ku| gariki)? (?:cheppandi|chepandi|cheppu|chepu|vivarinchandi|vivarinchu|ardham cheppandi))$/ },
  // "pharmacist check", "check the medicine", "dawai check karo", "mandulu check cheyyandi"
  // Devanagari and Telugu script romanize "pharmacist check" as "pharmasist chek" and "pharmacy" as "pharmesi" / "pharmasi".
  { intent: 'dispense', roles: ['doctor', 'nurse'], re: /^(?:(?:pharmacist|pharmacy|farmasist|farmacist|pharmasist|pharmesi|pharmasi|farmesi|farmasi)(?: (?:check|chek))?(?: mode)?|(?:check|chek) (?:the )?(?:medicine|medicines|box|strip|dispensing)|(?:dawai|dawa|dava|davai|mandu|mandulu) (?:check|chek)(?: karo| kijiye| cheyyandi| cheyandi)?)$/ },
];

// Lowercase, romanized (Devanagari / Telugu script as the app reads commands), punctuation and hyphens as spaces.
function wakeText(text) {
  return romanizeIndic(String(text || '')).toLowerCase()
    .replace(/['’‘`]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    // Server speech (Sarvam) can run words together: "Clinvox Maxpatient", "nextpatient".
    .replace(/\b([a-z]{3,})(patients?)\b/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Hands-free wake phrases on the desk. The wake word must start the utterance ("ClinVox, next patient"),
 * so "next patient please come in" said in the room does nothing. Returns {intent} or null:
 * doctor: 'next' (call the next patient), 'walkin' (new consultation); nurse: 'intake' (new patient), 'print';
 * both: 'off' (stop listening), 'explain' (read the prescription to the patient), 'dispense' (pharmacist check);
 * the wake word alone: 'wake'. Said with "Sarvam" instead of "ClinVox", the result also has wakeWord: 'sarvam'
 * (the app then listens through Sarvam for that patient). With `awake` (just after "ClinVox" alone,
 * answered with "Yes?") one command is accepted without the wake word. Anything else is null.
 */
export function parseWake(text, { role = null, awake = false } = {}) {
  const t = wakeText(text);
  if (!t) return null;
  const m = t.match(WAKE_RE);
  if (!m && !awake) return null;
  let rest = m ? t.slice(m[0].length) : t;
  for (let changed = true; changed;) {
    const before = rest;
    rest = rest.replace(WAKE_RE, '').replace(WAKE_LEAD_FILLER_RE, '').replace(WAKE_TAIL_FILLER_RE, '').trim();
    changed = rest !== before;
  }
  const via = m && SARVAM_WAKE_RE.test(t) ? { wakeWord: 'sarvam' } : {};
  if (!rest) return m ? { intent: 'wake', ...via } : null;
  const r = role === 'doctor' || role === 'nurse' ? role : null;
  const hit = WAKE_INTENTS.find((x) => x.roles.includes(r) && x.re.test(rest));
  if (hit && hit.intent === 'explain') return { intent: 'explain', ...explainCommand(rest), ...via };
  return hit ? { intent: hit.intent, ...via } : null;
}

/**
 * Chrome's alternative guesses for one phrase, best first: the first that is a wake command wins, so
 * "clean water next patient" (best guess) with "clean box next patient" (second guess) still calls the
 * patient. Returns { hit, text } or null.
 */
export function parseWakeAlternatives(texts, opts = {}) {
  for (const text of (Array.isArray(texts) ? texts : [texts])) {
    const hit = parseWake(text, opts);
    if (hit) return { hit, text };
  }
  return null;
}

/**
 * True when the phrase starts with the wake word ("ClinVox …", "clean box …"), whether or not a command
 * followed. The app uses it to show what it heard when the command was not understood, so a tester sees
 * why nothing happened instead of silence.
 */
export function heardWakeWord(text) {
  return WAKE_RE.test(wakeText(text));
}

/**
 * The wake word followed by a command that belongs to the other desk ("ClinVox, next patient" said on the
 * nurse desk): a short spoken hint, so it does not feel ignored. parseWake still returns null for these,
 * and anything else after the wake word (room talk) gets no hint.
 */
export function wakeHint(text, { role = null, awake = false } = {}) {
  const t = wakeText(text);
  const m = t.match(WAKE_RE);
  if ((!m && !awake) || (role !== 'doctor' && role !== 'nurse')) return null;
  const rest = (m ? t.slice(m[0].length) : t).replace(WAKE_LEAD_FILLER_RE, '').replace(WAKE_TAIL_FILLER_RE, '').trim();
  if (!rest) return null;
  const other = role === 'doctor' ? 'nurse' : 'doctor';
  const hit = WAKE_INTENTS.find((x) => x.roles.includes(other) && !x.roles.includes(role) && x.re.test(rest));
  if (!hit) return null;
  return role === 'nurse'
    ? 'On the nurse desk, say: ClinVox, new patient. Or: ClinVox, print.'
    : 'On the doctor desk, say: ClinVox, next patient. Or: ClinVox, walk in.';
}

// Phrases that end a hands-free dictation when they are the last thing said ("…review in 4 days. Done.").
const END_PHRASES = [
  'end dictation', 'stop dictation', 'dictation over', 'dictation done', 'dictation finished', 'dictation khatam',
  'thats all', 'that is all', 'thats it', 'that is it', 'i am done', 'im done', 'all done', 'done', 'finish', 'finished',
  'bas itna hi', 'bas itna', 'bas itana', 'bas itni', 'bas', 'ho gaya', 'ho gya', 'ho gayi',
  'aipoyindi', 'ayipoyindi', 'aypoyindi', 'chaalu', 'chalu', 'inthe', 'inte', 'anthe',
  // English said in Devanagari / Telugu script: "दैट्स ऑल", "स्टॉप डिक्टेशन", "फिनिश" (as romanized)
  'daits ol', 'dait iz ol', 'stop dikteshan', 'stap dikteshan', 'and dikteshan', 'end dikteshan', 'phinish', 'phinisht',
].map((p) => p.split(' ')).sort((a, b) => b.length - a.length);
const END_TAIL_FILLERS = new Set(['please', 'pls', 'ji', 'jee', 'thanks', 'sir', 'madam', 'andi']);
// Native-script end words whose romanization is ambiguous ("डन" is "dan", "అంతే" "that's all" and "అంటే" "that means"
// are both "ante"), matched by their script spelling only.
const NATIVE_END_WORDS = new Map([['डन', 'done'], ['డన్', 'done'], ['అంతే', 'anthe']]);
// The same words inside the dictation itself: "chest x-ray done", "has been done", "finish the course",
// "bukhar kam ho gaya", "teen din ho gaya", "BP ki dawai chalu", "Amlodipine chalu", "mandulu aipoyindi".
const DONE_CONTENT_RE = /^(?:work|already|been|being|was|is|are|were|has|have|had|not|get|got|be|well)$/;
// Tests, scans and procedures: "done" within three words of one is a result ("USG abdomen done", "chest X ray done").
const DONE_TEST_RE = /^(?:xray|xrays|ray|test|tests|scan|scans|ultrasound|usg|sonography|doppler|ecg|ekg|echo|tmt|cbc|lft|kft|rft|mri|ct|hba1c|tsh|thyroid|lipid|profile|panel|routine|culture|urine|stool|sputum|smear|pap|pcr|rtpcr|rbs|fbs|ppbs|grbs|widal|ns1|endoscopy|colonoscopy|angiography|angiogram|dressing|surgery|operation|vaccination|vaccine|injection|procedure|biopsy|investigation|investigations|report|reports|nebulization|nebulisation|checkup)$/;
const FINISH_CONTENT_RE = /^(?:course|antibiotic|antibiotics|medicine|medicines|tablets|has|have|had|was|is|not|already|to|will|should|must|please|dont|never)$/;
const HO_GAYA_END_RE = /^(?:bas|ok|okay|sab|chalo|ab|aur|dictation|prescription|done|itna|itana|likh|likha|likhna)$/;
const CHALU_CONTENT_RE = /^(?:dawai|davai|dawa|dava|dawaai|davaai|medicine|medicines|tablet|tablets|goli|treatment|ilaj|course|rakho|rakhna|mg|ml|mcg|units?|\d.*|daily|od|bd|bid|tds|tid|qid|hs|sos|roz|rozana|roj|subah|sham|raat|night|morning|evening|food|khana|khane|baad|pehle)$/;
const AIPOYINDI_CONTENT_RE = /^(?:mandulu|mandu|tablets|tablet|course|injection|syrup)$/;

function endPhraseIsContent(phrase, prev, prevBoundary, clause) {
  if (!prev || prevBoundary) return false;
  switch (phrase) {
    case 'done': return DONE_CONTENT_RE.test(prev) || clause.some((w) => DONE_TEST_RE.test(w));
    case 'finish': case 'finished': return FINISH_CONTENT_RE.test(prev);
    case 'ho gaya': case 'ho gya': case 'ho gayi': return !HO_GAYA_END_RE.test(prev);
    case 'chaalu': case 'chalu': return CHALU_CONTENT_RE.test(prev) || Boolean(drugIdentity(prev));
    case 'aipoyindi': case 'ayipoyindi': case 'aypoyindi': return AIPOYINDI_CONTENT_RE.test(prev);
    default: return false;
  }
}

/**
 * Hands-free dictation: did the doctor end it with "done", "that's all", "ho gaya", "bas", "aipoyindi", "chaalu", "inthe"…?
 * Returns {text, ended}: the dictation without the end phrase (and a "ClinVox" or "please"/"thank you" around it).
 * The phrase must be the last thing said, and the same words used as content ("x-ray done", "kam ho gaya") do not count.
 * `pauseAt`: where the newest finished phrase starts in `text`. The recogniser finishing a phrase means the speaker
 * paused, so an end phrase said on its own there ("…for two days" [pause] "ho gaya") counts like "two days, ho gaya".
 */
export function stripEndPhrase(text, { pauseAt = 0 } = {}) {
  const raw = String(text ?? '');
  const toks = [];
  for (const m of raw.matchAll(/\S+/g)) {
    const native = NATIVE_END_WORDS.get(m[0].replace(/^\p{P}+|\p{P}+$/gu, ''));
    toks.push({ start: m.index, raw: m[0], w: native || romanizeIndic(m[0]).toLowerCase().replace(/[^a-z0-9]/g, '') });
  }
  let end = toks.length; // tokens [0, end) are kept
  let ended = false;
  const words = () => toks.slice(0, end).filter((t) => t.w);
  for (let pass = 0; pass < 3; pass++) {
    let ws = words();
    let n = ws.length;
    // "done, thank you", "bas ji": polite words after the end phrase go with it.
    while (n && (END_TAIL_FILLERS.has(ws[n - 1].w) || (n > 1 && ws[n - 2].w === 'thank' && ws[n - 1].w === 'you'))) n -= ws[n - 1].w === 'you' ? 2 : 1;
    const phrase = END_PHRASES.find((p) => p.length <= n && p.every((w, i) => ws[n - p.length + i].w === w));
    if (!phrase) break;
    const first = ws[n - phrase.length];
    const k = toks.indexOf(first);
    const prev = n - phrase.length > 0 ? ws[n - phrase.length - 1] : null;
    // A pause the recogniser wrote as punctuation ("five days, done") marks the phrase as said on its own.
    const boundary = Boolean(prev) && (/[,.;:!?।]$/.test(prev.raw) || toks.slice(toks.indexOf(prev) + 1, k).some((t) => !t.w)
      || (pauseAt > 0 && prev.start < pauseAt && first.start >= pauseAt));
    // The words of the same clause just before the phrase, at most three ("USG abdomen done": usg, abdomen).
    const clause = [];
    for (let i = k - 1; i >= 0 && clause.length < 3; i--) {
      if (!toks[i].w || (clause.length && /[,.;:!?।]$/.test(toks[i].raw))) break;
      clause.push(toks[i].w);
    }
    if (endPhraseIsContent(phrase.join(' '), prev?.w, boundary, clause)) break;
    end = k;
    ended = true;
    // "ClinVox, done": the wake word said before the end phrase goes too.
    ws = words();
    const tail2 = ws.slice(-2).map((t) => t.w).join(' ');
    const tail1 = ws.length ? ws[ws.length - 1].w : '';
    const wakeOnly = new RegExp(`^${WAKE_WORD}$`);
    if (ws.length >= 2 && wakeOnly.test(tail2)) end = toks.indexOf(ws[ws.length - 2]);
    else if (tail1 && wakeOnly.test(tail1)) end = toks.indexOf(ws[ws.length - 1]);
  }
  if (!ended) return { text: raw, ended: false };
  const cut = end < toks.length ? toks[end].start : raw.length;
  return { text: raw.slice(0, cut).replace(/[\s,;:–—-]+$/, ''), ended: true };
}
