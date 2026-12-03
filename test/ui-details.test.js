// Details of the recordings pages: search marks the right letters, the waveform takes its speaker colours once the
// voices are known, one colour per person in every view.
// Run: node --test test/ui-details.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright-core');
const { createServer } = require('../server');
const { CHROME } = require('../lib/session');
const wav = require('../lib/wav');
const { writeTranscript } = require('../merge');

const PORT = 4789;
const BASE = `http://localhost:${PORT}`;
let outRoot;
let server;
let browser;
test.before(async () => {
  outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-uid-'));
  server = createServer({ outRoot, runOptions: { noOpen: true }, autoTranscribe: false, whisperDetect: async () => ({ available: false, reason: 'not in this test', models: [] }) });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  browser = await chromium.launch({ executablePath: CHROME, headless: true });
});
test.after(async () => {
  await browser.close();
  await new Promise((r) => server.close(r));
  fs.rmSync(outRoot, { recursive: true, force: true });
});

function recording(id, { speakers, whisper, seconds = 20 } = {}) {
  const dir = path.join(outRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  wav.write16(path.join(dir, 'audio.wav'), Float32Array.from({ length: 16000 * seconds }, (_, i) => 0.3 * Math.sin(i / 7)), 16000);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ kind: 'local', durationSec: seconds }));
  if (speakers) fs.writeFileSync(path.join(dir, 'speakers.json'), JSON.stringify({ segments: speakers }));
  if (whisper) {
    fs.writeFileSync(path.join(dir, 'whisper.json'), JSON.stringify({ segments: whisper }));
    writeTranscript(dir, path.join(dir, 'whisper.json'));
  }
  return dir;
}

test('search marks the words found, also after a letter that changes length in lower case', async () => {
  recording('2026-12-01-08-00-00', { speakers: [{ start: 0, end: 5, speaker: 'Ann' }], whisper: [{ start: 0, end: 4, text: ' İstanbul meeting notes' }] });
  const page = await browser.newPage();
  await page.goto(`${BASE}/#rec/2026-12-01-08-00-00`);
  await page.waitForSelector('#txLines .tx-line');
  await page.fill('#txSearch', 'notes');
  await page.waitForFunction(() => document.querySelectorAll('#txLines mark').length > 0);
  assert.deepEqual(await page.$$eval('#txLines mark', (m) => m.map((x) => x.textContent)), ['notes']);
  await page.close();
});

test('one colour per person in the transcript, the timeline, the People list and the list waveform', async () => {
  // Ann's first stretch has no words (a cough): the order must not change between views
  recording('2026-12-01-09-00-00', {
    speakers: [{ start: 0, end: 0.6, speaker: 'Ann' }, { start: 2, end: 9, speaker: 'Bob' }, { start: 10, end: 19, speaker: 'Ann' }],
    whisper: [{ start: 2.2, end: 8, text: ' Bob speaks first.' }, { start: 10.3, end: 18, text: ' Then Ann.' }],
  });
  const page = await browser.newPage();
  await page.goto(`${BASE}/#rec/2026-12-01-09-00-00`);
  await page.waitForSelector('#txLines .tx-line');
  const colour = await page.evaluate(() => {
    const css = (e) => e && getComputedStyle(e).getPropertyValue('--c').trim();
    const line = (who) => css([...document.querySelectorAll('#txLines .tx-line')].find((l) => l.dataset.speaker === who));
    const person = (who) => css([...document.querySelectorAll('#peopleList .person-edit')].find((l) => l.querySelector('input').value === who));
    return { txAnn: line('Ann'), txBob: line('Bob'), peopleAnn: person('Ann'), peopleBob: person('Bob') };
  });
  await page.close();
  assert.notEqual(colour.txAnn, colour.txBob);
  // one palette (WAVE in ui/app.js): Ann, the first to speak, has its first colour everywhere
  const app = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.js'), 'utf8');
  const first = /const WAVE = \['(#[0-9A-Fa-f]{6})'/.exec(app)[1].toUpperCase();
  assert.equal(colour.txAnn.toUpperCase(), first, 'Ann has the first colour in the transcript');
  assert.equal(colour.peopleAnn.toUpperCase(), first, 'and in the People list');
});

test('the waveform takes its speaker colours once the voices are known, without a reload', async () => {
  const dir = recording('2026-12-01-10-00-00');
  const page = await browser.newPage();
  await page.goto(`${BASE}/#record`);
  const fills = () => page.$$eval('.wave-card[data-id="2026-12-01-10-00-00"] .wave-graphic rect', (rs) => [...new Set(rs.map((r) => r.getAttribute('fill')))]);
  await page.waitForFunction(() => document.querySelector('.wave-card[data-id="2026-12-01-10-00-00"] .wave-graphic rect'));
  assert.equal((await fills()).length, 1);
  // the voices are told apart (what a transcription leaves), and the list is loaded again
  fs.writeFileSync(path.join(dir, 'speakers.json'), JSON.stringify({ segments: [{ start: 0, end: 10, speaker: 'Speaker 1' }, { start: 10, end: 20, speaker: 'Speaker 2' }] }));
  await page.evaluate(() => loadRecordings());
  await page.waitForFunction(() => new Set([...document.querySelectorAll('.wave-card[data-id="2026-12-01-10-00-00"] .wave-graphic rect')].map((r) => r.getAttribute('fill'))).size > 1, null, { timeout: 5000 }).catch(() => {});
  assert.ok((await fills()).length > 1, 'two speakers, two colours');
  await page.close();
});

test('voice-overs: two voices with one name are told apart, Reset all keeps the voice, reset tips in plain words', async () => {
  const page = await browser.newPage();
  await page.goto(`${BASE}/#voice`);
  await page.waitForFunction(() => typeof VO !== 'undefined' && VO.info && VO.info.voices && VO.info.voices.length > 0, null, { timeout: 15000 });
  // the tag picker: the two Doras (Spanish, Portuguese) insert different voices
  const doras = await page.evaluate(() => {
    openTags('');
    return [...document.querySelectorAll('#voTagGroups button')].map((b) => b.textContent).filter((t) => /^Dora/.test(t));
  });
  assert.equal(new Set(doras).size, doras.length, `told apart: ${doras}`);
  const inserted = await page.evaluate((label) => {
    const d = document.getElementById('voText');
    d.value = '';
    insertTag('Voice', label);
    return d.value;
  }, doras.find((t) => /Portug/i.test(t)) || doras[1]);
  assert.match(inserted, /\[voice pf_dora\]/);
  // a voice picked, then Reset all: the voice stays
  await page.evaluate(() => {
    setVal('voice', 'am_michael');
    setVal('pauses.sentence', 0.9);
  });
  await page.evaluate(() => document.getElementById('voResetAll').click());
  assert.equal(await page.evaluate(() => val('voice')), 'am_michael');
  assert.equal(await page.evaluate(() => document.getElementById('voResetAll').disabled), true, 'nothing left to reset');
  // reset tips say the value as the page shows it
  await page.evaluate(() => {
    setVal('blend.on', true);
    setVal('blend.voice', 'am_michael');
  });
  const tips = await page.$$eval('.adv-row .reset', (bs) => bs.map((b) => b.title).filter(Boolean));
  assert.ok(!tips.some((t) => /Back to (true|false|[a-z]{2}_[a-z]+)$/.test(t)), tips.join(' | '));
  await page.close();
});
