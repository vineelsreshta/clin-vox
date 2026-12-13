# ClinVox

**Voice-first prescriptions for India's busy outpatient clinics.**
The doctor speaks the consultation in English, Hindi or Telugu (or a mix). ClinVox turns it into a structured visit note and a printable prescription, reads it back, and saves it only when the doctor says **"Confirm"**.

Built for the Scaler × Wispr Flow hackathon *India Runs on Voice*, in the Healthcare access theme.

| Dictate | Review: blocked until complete | Review: Telugu + English | Prescription |
|---|---|---|---|
| ![Dictate](docs/1-dictate.png) | ![Missing duration](docs/2-review-missing.png) | ![Telugu sample](docs/3-review-telugu.png) | ![Prescription](docs/4-prescription.png) |

---

## Run it (one command, no keys)

```bash
docker compose up --build
```

Then open **http://localhost:3000** in **Chrome or Edge**. Those browsers support the live microphone. In any other browser, type or dictate into the text box.

- **No API key is needed.** Extraction runs on the device, and the header shows *"Extraction: Local · AI key not set"*.
- If you don't have Docker, run `node server.js` instead (Node 18+, no `npm install` needed).
- To run the tests: `npm test` (180 tests, using Node's built-in test runner). To score the parser and the safety gate on 104 scripted dictations and 42 voice commands: `npm run eval` (see [Safety checks](#safety-checks)).

## Try it in 60 seconds

1. Click **New consultation**.
2. Tap the mic (or hold **Space**) and speak, for example:
   > *"Patient Rajesh, 42, fever and dry cough for three days; prescribe Azithromycin 500 mg once daily for five days, Paracetamol 650 mg SOS, review in four days."*

   If you have no mic, click a **sample** chip: English, Hindi + English, Telugu + English, Missing duration, or Self-correction.
3. Stop the mic, or click **Structure it**. The app fills in the record and reads it back aloud.
4. Say **"Confirm"** (or tap **Confirm & save**). You get a printable prescription, a copy-as-text version, and a **FHIR R4** export.

On the review screen, try the **"Missing duration"** sample. The **Confirm** button stays disabled and the app asks *"Duration for Amoxicillin?"*. Saying *"Amoxicillin for five days"* fixes it, and saying *"Confirm"* saves it, all by voice.

To skip the buttons altogether, turn on **🎙 Hands-free** in the top bar and say *"ClinVox, walk-in"*: see [Hands-free mode](#hands-free-mode).

## Hands-free mode

A doctor examining a patient, or a nurse taking vitals, should not have to touch a screen to start or finish a dictation. Turn on **🎙 Hands-free** in the top bar (or in **Settings**). That one click lets the browser ask for the microphone; after it, everything is by voice:

| Say | Where | What happens |
|---|---|---|
| *"ClinVox, next patient"* (also "call next", "agla patient", "next patient pilavandi") | Doctor desk | Opens the next patient from the queue, exactly like **Call next patient**, and starts listening for the dictation. With nobody waiting it says *"Nobody is waiting"*. |
| *"ClinVox, walk-in"* (also "new patient", "new consultation") | Doctor desk | Starts a walk-in consultation and listens. |
| *"ClinVox, new patient"* (also "new intake", "naya patient", "kotha patient") | Nurse desk | Starts a patient intake and listens. |
| *"ClinVox, print"* | Nurse desk | Prints the oldest prescription that is ready and not printed yet, then goes back to the desk. |
| *"Sarvam, next patient"* (or any command above with *"Sarvam"* in place of *"ClinVox"*) | Either desk | Does the same, and that patient's dictation and review commands are heard by **Sarvam** speech-to-text (needs `SARVAM_API_KEY`), whatever Settings say. Back on the desk, *"ClinVox"* follows Settings again. The wake word itself stays on the browser's speech. |
| *"ClinVox"* alone | Either desk | Answers *"Yes?"* and takes one of the commands above without the wake word for the next 6 seconds. |
| *"done"*, *"that's all"*, *"finish"*, *"end dictation"*, *"ho gaya"*, *"bas"*, *"aipoyindi"*, *"chaalu"*, *"inthe"* as the last words, or a pause of about 3.5 seconds | While dictating | Ends the dictation (the end phrase is not kept), structures it, reads it back and listens for commands. |
| *"Save"*, *"Send"* and every other review command | Review screen | Exactly as without hands-free. Saving goes through the same safety gate: a blocked save asks the missing question and keeps listening. **Nothing is ever saved automatically.** After save, send or discard, the desk listens for "ClinVox" again. |
| *"ClinVox, stop listening"* / *"ClinVox, hands-free off"* | Desk or review screen | Turns hands-free off. |

- **The wake word comes first.** *"Next patient, please come in"* said to the patient does nothing. Speech recognition often hears "ClinVox" as "clin vox", "clean vox", "clinic vox", "clean box" or "klinvox", or writes it in Devanagari or Telugu script; all of these work.
- **End words used as content don't end the dictation**: "USG abdomen done", "chest X ray done", "bukhar kam ho gaya", "Amlodipine 5 mg once daily chalu". Said on their own after a pause ("…for two days." *pause* "Ho gaya."), they do.
- In hands-free mode the record is always read back (even with automatic read-back off in Settings) and the review screen keeps listening.
- Only one microphone session is open at a time. The desk listener pauses while the tab is hidden and restarts by itself when Chrome ends a session. If the microphone is blocked or missing, hands-free turns itself off with a message; it also turns off after 30 minutes without a voice command.
- It uses the same speech choice as the rest of the app (on-device when available, otherwise the browser's cloud speech if allowed in Settings), so it needs Chrome or Edge. With hands-free off, the app works exactly as before.

## Clinic workflow: nurse → queue → doctor → print

Each device chooses a role once (**Nurse** or **Doctor**, switch any time from the top bar).

| Who | What they do |
|---|---|
| **Nurse** | Taps **New patient intake** and says the name, age, sex, mobile number, complaints and vitals (BP, temperature, pulse, sugar, SpO2, weight) in English, Hindi, Telugu or a mix. Checks the result and the patient's **history** (earlier prescriptions shown like small prescriptions; if there are none, earlier visits and vitals), adds a note if needed, then says **"Send"**. The patient joins today's queue with a **token number** and an estimated wait. |
| **Doctor** | Sees the **waiting queue** on their own device within a few seconds, with each patient's waiting time. **Call next patient** opens the consultation with the nurse's intake already filled in, the patient's history, and one-tap suggestions from the last prescription (or say **"same as last time"**). Dictates the prescription, adds notes (**"note: recheck BP next visit"**), then says **"save"**. The prescription goes back to the nurse; the doctor moves on to the next patient. |
| **Nurse (after the doctor)** | The prescription appears under **"From the doctor: ready to print"** with a notification. The nurse taps **Print**, gives it to the patient and taps **Handed over**. If the doctor edits it later, it comes back to the print list. |

The queue and saved prescriptions live on the clinic's own ClinVox server (a Docker volume), never in a cloud, so a nurse's tablet and the doctor's computer share them. Opened without the server, one device still works on its own.

**Printing** is done at the nurse desk: **Print** opens the computer's print dialog with an A5 prescription. To print straight to the default printer with no dialog, start Chrome with `--kiosk-printing`.

**Other devices on the clinic network.** Set `CLINIC_PIN` so patient records need a PIN. Browsers only allow the microphone on another device over **HTTPS**: put `cert.pem` and `key.pem` in `./certs` (for example made with `mkcert`) and enable `TLS_CERT` / `TLS_KEY` in `docker-compose.yml`. On the server computer itself, `http://localhost:3000` works without this.

## What it does

| Step | What happens |
|---|---|
| **Speak** | Live dictation with the browser's Web Speech API (`en-IN`, `hi-IN`, `te-IN`), push-to-talk with Space, or dictate into the text box with **Wispr Flow** or any other dictation tool. |
| **Structure** | An **on-device parser** extracts the patient, complaints with their durations, findings (BP, sugar…), diagnosis, medicines (strength, unit, frequency, duration, SOS, instructions), advice and follow-up. It understands mixed speech ("do din se pet dard", "sugar levels ekkuva ga unnayi", "continue cheyyandi"), Indian prescription shorthand (OD/BD/TDS/QID/HS/SOS/AC/PC, `1-0-1`), common brand names (Dolo → Paracetamol, Pan → Pantoprazole) and self-corrections ("500, no, make it 650"). |
| **Check** | Safety rules block saving an empty prescription (no medicines and no advice) and block saving until every medicine has a strength, unit, frequency and duration (or SOS/continue). Doses above the usual maximum, allergies, drugs not in the list, misheard drug names, **sound-alike brands that don't fit the visit** (Oleanz for high BP) and **brands shared by two medicines** (Linamac) also block saving until the doctor confirms them (see [Safety checks](#safety-checks)). Warnings flag units that weren't spoken, **unusual strengths** (e.g. "fifteen" heard as "fifty") and other **sound-alike drugs** (Metformin ↔ Metronidazole). |
| **Read back** | Speech synthesis reads a short summary and asks for anything missing ("Duration for Amoxicillin?"). Then it listens for a command. |
| **Voice commands** | In English, Hindi or Telugu: "Save" / "Confirm", "Send" (nurse), "Same as last time", "BP 120 by 80", "temperature 101", "diagnosis viral fever", "advice …", "stop Amoxicillin", "give/start/add <any medicine>" (spelling mistakes from speech are matched to the drug list), "Amoxicillin for 5 days", "Change Paracetamol to 500 mg", "Add Cetirizine 10 mg at night for 5 days", "Remove Cetirizine", "Note: …", "Review in 1 week", "Read back", "Discard" (asks twice). "Don't confirm" never saves. With an AI key set, commands the on-device parser doesn't understand are sent (as text) to the AI model, which returns a checked JSON patch of the record. The AI can only edit fields: it can never confirm, save or discard. |
| **Unsure fields** | With an AI key set, the model also lists fields it was unsure about (`missingOrUnclear`). They are highlighted in amber on the review screen until the doctor checks or edits them. |
| **Output** | An A5 printable prescription, copy as text (for WhatsApp or a hospital system), and a **FHIR R4 Bundle** (Patient, Encounter, Condition, Observation, MedicationRequest, Appointment) ready for ABDM/ABHA integration. |
| **OPD data** | The doctor's desk shows today's **OPD summary** (visits confirmed, confirmed by voice, medicines prescribed, follow-ups, top complaints and medicines) and exports all confirmed visits as **CSV** for the clinic or health department. The CSV is created in the browser. |

## Safety checks

Saving stays blocked while any of these is open. Missing details are asked first, then each warning is read out one at a time; the doctor says **"yes"** ("haan ji", "avunu", "correct", "theek hai") or taps **I've checked** to confirm it. Editing that medicine later asks again, and the confirmation is stored with the visit.

- **Dose limits:** daily dose = strength × tablets per dose × doses a day, checked against the usual adult maximum for about 20 common OPD drugs (`public/js/limits.js`, from the National Formulary of India, BNF and product labels). Example: "Paracetamol 1000 mg, 2 tablets, four times a day" is 8 g a day. Vitamin D3 60,000 IU is allowed only weekly or as a single dose.
- **Allergy check:** an allergy written in the nurse's note, the findings or the dictation ("allergic to penicillin", "penicillin se allergy", Devanagari and Telugu script too) is checked against the medicines, including penicillin → cephalosporin cross-reaction, NSAIDs and sulfa. "No known drug allergies" is ignored.
- **Durations and repeats:** a fixed course longer than 180 days, a duration equal to the strength ("Dolo 650 … 650 days"), and the same medicine prescribed twice with different doses all need the doctor's confirmation.
- **Unlisted drugs:** a real drug that is not in the demo formulary is recognised from a list of about 650 generic names (mostly the Jan Aushadhi / PMBJP list, `public/js/known-drugs.js`). It is kept under its own name and flagged, never swapped for a sound-alike (Lorazepam is not turned into Clonazepam).
- **Misheard names:** when a misheard word is matched to a formulary drug ("amoxicilin" → Amoxicillin), the app says what it heard and asks.
- **Look-alike / sound-alike brands (LASA):** Indian brand names collide ([The Lancet Regional Health – Southeast Asia, 2024](https://thesouthfirst.com/health/look-alike-sound-alike-medicine-in-indian-market-can-cause-significant-health-threat-lancet/)): Olvance (olmesartan, blood pressure) sounds like Oleanz (olanzapine, an antipsychotic), and "Linamac" is sold as both linagliptin (diabetes) and lenalidomide (cancer). When a sound-alike drug does not fit the visit but its partner does ("Oleanz" for high BP), saving is blocked: *"You said Oleanz… This visit is about high blood pressure. Did you mean Olvance?"* The doctor says **yes** to keep it, or **"change it to Olvance"** / **"I meant Olvance"** to swap the medicine and keep its dose. A brand shared by two medicines is confirmed the same way.
- **Generic name, brand and purpose on the prescription:** every line prints the generic name, the brand said in brackets and what it is for ("Olmesartan (Olvance), for blood pressure"), so the pharmacist and the patient can tell sound-alike brands apart.
- **Pharmacist check:** on the prescription screen, **💊 Pharmacist check** lets the pharmacist say or type the medicine they picked ("Olvance 20"). ClinVox answers **OK** (same medicine, any brand), **check the box** (a shared brand) or **STOP** (a sound-alike brand, the wrong strength, or a medicine not prescribed), out loud and on screen (`public/js/dispense.js`).
- **Safer dictation and commands:** "3 days, no, 5 days" keeps 5, but "for 3 days, no alcohol for 7 days" keeps 3; "maximum 4 times a day" is a limit, not the frequency; "stop Amlodipine" adds "Stop Amlodipine" advice instead of prescribing it; "2 tablets" is a count, not 2 mg. "Send him for chest x-ray" never saves, "cancel cetirizine" removes only Cetirizine, and "change Amoxicillin to 7" asks "milligrams or days?".
- **Server-side gate:** the server runs the same check on every save (`PUT /api/visits/:id` returns 422 `unsafe_record`), so the API cannot be used to skip it. With `CLINIC_PIN` set, 10 wrong PINs within 10 minutes lock that address out for a while.
- **Evaluation:** `npm run eval` scores the parser and the gate on `eval/cases.json` (104 dictations, 42 commands, including the `brand-safety` group) and reports micro-F1, exact prescriptions and **unsafe passes** (Save enabled on a wrong or must-block prescription). `npm run eval -- --file eval/heldout.json` runs 15 separately written dictations; currently 13/15 are exact and the other 2 are blocked for review, with 0 unsafe passes. `--strict` exits 1 on any unsafe pass.

## Explaining the prescription to the patient

On a saved prescription, **🗣 Explain to patient** reads the medicines aloud in Telugu, Hindi or English: what each one is for, how often, before or after food and for how long. The sentences come from fixed templates filled from the checked prescription, never from machine translation. Then it asks one question ("Metformin రోజుకు ఎన్ని సార్లు వేసుకోవాలి?") and listens: a wrong answer is corrected and explained again, and the result ("understood ✓" or "explain in person") is saved and printed. Hands-free: "ClinVox, explain to the patient", "patient ko samjhao" or "patient ki cheppandi"; "ClinVox, pharmacist check" opens the pharmacist check the same way. Telugu and Hindi voices depend on the device: Edge and Android phones usually have them; the text is always shown.

## Wispr Flow and server speech

- **Wispr Flow mode:** tap **⌨ Dictate with Wispr Flow** on the dictation screen and use Flow's own shortcut. End with "done" and ClinVox structures it by itself; on the review screen, Flow a command ("change it to Olvance") into the command box. Prescriptions dictated this way say so.
- **Server speech (optional, off by default):** set `WISPR_FLOW_API_KEY` (Wispr Flow's API, for approved organisations), `SARVAM_API_KEY` (Sarvam's speech-to-text, from dashboard.sarvam.ai) or `ASR_URL` (your own open-source model, e.g. EkaCare's Parrotlet-A, AI4Bharat IndicConformer or Whisper; see `tools/asr-server.md`). A **🎙 Record with …** button then sends 16 kHz WAV to `/api/transcribe`; Flow and your own model get the formulary's drug and brand names as vocabulary, and Sarvam gets dictations over 28 seconds in pieces cut at pauses (its REST limit is 30 seconds). With Sarvam, the **microphones listen through it by default** (intake and consultation dictation, review commands, the 🎙 buttons, the pharmacist and patient answers): each phrase is cut at its pause and sent through the server. The hands-free wake word "ClinVox" stays on the browser's speech (quick, and nothing is sent while waiting for it). Turn it off in Settings to use the browser's speech everywhere. Whatever engine writes the text, the same safety gate checks it.

## Real-speech testing (tester page)

Open **/test.html** on the running app (for example `https://<your-app>/test.html`) in Chrome on a laptop or an Android phone. A tester enters their name, picks the languages they can read (English, Hindi + English, Telugu + English) and their microphone, then reads about 8 short prescriptions aloud (Part A). After each one the page shows what the speech engine heard and whether ClinVox produced the right prescription (or held it for the doctor, as it should). No audio is kept, only the text the speech engine returned. In Part B the tester runs eight short tests in the app as the doctor (`TEST_CASES` in `tester-core.js`: save by voice, a missing duration, the Oleanz/Olvance look-alike, Linamac, the pharmacist check, an allergy, Hindi/Telugu, hands-free) and marks each one Worked, Didn't work or Didn't try, with an optional note. At the end the tester taps **Send on WhatsApp** (or Copy / Download) to send both parts to the team; sending again later is fine, the latest marks win.

```bash
npm run tester:import -- results/*.txt        # pasted messages, an exported WhatsApp chat or downloaded files
                                              # -> eval/real-speech.json + real-speech-readings.csv + real-speech-scenarios.csv
npm run eval -- --file eval/real-speech.json  # exact prescriptions, unsafe passes and WER on real speech, per microphone
```

The dictations come from `eval/cases.json` (misspelt and simulated-error cases are left out); after editing the cases, run `npm run tester:scripts` to regenerate `public/js/tester-scripts.js`.

## Optional: AI extraction

The app is complete without AI. To compare against an AI model, create `.env` next to `docker-compose.yml`:

```bash
cp .env.example .env   # then set LLM_API_KEY (and LLM_BASE_URL / LLM_MODEL if needed)
docker compose up --build
```

Any **OpenAI-compatible** chat API works: OpenAI, Google Gemini's OpenAI endpoint, OpenRouter, Groq, or a model on your own machine such as Ollama. Only **text** is sent (the transcript, or a voice command plus the current record), never audio. If the AI call fails or times out, the app switches back to the on-device parser automatically.

## Privacy and safety by design

- **Speech on the device where the browser supports it.** ClinVox uses Chrome's on-device speech recognition when the language pack is available (a download button appears when it can be installed). Otherwise it can use the browser's cloud speech service; the header says which one is in use (*"Processing: Local"* or *"Processing: Cloud (demo)"*), and **Settings → cloud speech off** guarantees audio never leaves the computer. ClinVox never stores audio.
- **Records stay in the clinic**, in one JSON file on the ClinVox server (`/app/data`, a Docker volume). Optional `CLINIC_PIN` protects them on the network. Unsent drafts are kept in the browser, so a reload never loses a consultation.
- The AI proxy only accepts JSON from the app itself (other websites are refused) and is rate limited, so nobody else can spend the clinic's API key.
- **Nothing is saved without an explicit Confirm**, and Confirm is disabled while required fields are missing or a safety warning is unconfirmed. The server checks this again on every save.
- The server never logs transcripts.
- All speech and extraction calls sit behind small modules (`speech.js`, `/api/extract`, `/api/command`), so an on-device or on-premise model can replace cloud services later.

## How it's built

```
server.js              zero-dependency Node server: static files, clinic store (queue + prescriptions), optional /api/extract and /api/command (AI proxy), optional HTTPS
public/index.html      app shell
public/css/styles.css  responsive UI with large touch targets and an A5 print layout
public/js/app.js       views: home → dictate → review (voice commands) → prescription
public/js/parser.js    on-device extraction for English / Hindi / Telugu mixed speech, plus the voice-command parser
public/js/clinical.js  demo formulary, safety checks, read-back and prescription text
public/js/limits.js    dose limits, frequency rules and allergy classes used by the safety checks
public/js/dispense.js  pharmacist check: the medicine handed over against the prescription (sound-alike brands, shared brands, strength)
public/test.html       tester page: read scripted prescriptions aloud (Part A), mark tests run in the app (Part B), send the results (js/tester.js, js/tester-core.js, js/tester-scripts.js)
public/js/known-drugs.js  real generic names outside the formulary, so they are flagged instead of mis-matched
public/js/speech.js    Web Speech API wrappers (recognition + synthesis)
public/js/fhir.js      FHIR R4 export
public/js/translit.js  Hindi (Devanagari) and Telugu script → romanized text, number words, drug names spoken in script
public/js/clinicApi.js clinic store client (queue, prescriptions), with a single-device fallback
public/js/store.js     browser storage for settings and the unsent draft
public/js/report.js    OPD summary and CSV export (no DOM, tested in Node)
test/parser.test.js    parser, commands, history and FHIR tests in English, Hindi and Telugu
test/server.test.js    server tests: AI proxy safety, clinic store, PIN, restart persistence
test/features.test.js  unsure fields, voice-edit patches, OPD summary and CSV
test/hands-free.test.js  wake phrases ("ClinVox, next patient") and end-of-dictation phrases in English, Hindi and Telugu
test/safety-*.test.js  safety checks: dictation, drugs, commands, warnings, server gate, cross-module contract
test/brand-safety.test.js  look-alike / sound-alike brands, shared brands, generic + purpose on the prescription, "change it to …"
test/dispense.test.js  pharmacist check
test/tester.test.js    tester page: case picking, scoring as the eval does, results text round trip, Part B tests behave as described, importer CSVs
eval/                  npm run eval: scripted and held-out dictations, command cases, scoring harness; import-tests.mjs turns tester results into eval/real-speech.json and two CSVs
```

There's no framework, build step or npm dependency, so `docker compose up` works first time.

## Limitations (prototype)

- The on-device parser uses rules and a ~30-drug demo formulary (other real drugs are kept but flagged for confirmation). It covers common OPD phrasing, not every way a doctor might speak. The optional AI mode handles more variety.
- Dose limits cover about 20 drugs and are adult oral maximums; there is no weight, age or renal adjustment.
- Live speech recognition quality depends on the browser engine, especially for mixed Telugu and Hindi with English. Dictating into the text box with Wispr Flow is the fallback.
- This is a documentation aid, not a clinical decision system. The doctor reviews and confirms every record.

## Roadmap

On-device speech models for Indian languages, a fuller drug database with dose ranges, ABDM sandbox integration (HPR/HFR registration, ABHA linking), Android tablet mode for OPD counters, and pilots in clinics in Andhra Pradesh and Telangana.

## License

MIT
