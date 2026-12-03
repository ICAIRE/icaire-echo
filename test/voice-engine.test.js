// The Standard voice-over engine: tags at the ends of the speed range, the pause tags, a sigh at a paragraph's end,
// the voice style matching the Ideas City reference bit for bit, a [voice] tag needing a language pack, names with
// brackets. Needs the Kokoro model (KOKORO_MODELS, or the app's models folder); skipped without it.
// Run: node --test test/voice-engine.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const kokoro = require('../lib/kokoro');
const tts = require('../lib/tts');

const modelDir = kokoro.findModelDir ? kokoro.findModelDir() : process.env.KOKORO_MODELS;
const skip = !modelDir && 'no Kokoro model here';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-vo-'));
test.after(() => fs.rmSync(work, { recursive: true, force: true }));
let n = 0;
async function make(text, changes = {}, preset = 'presenter') {
  const settings = kokoro.settingsFor(preset, { music: { on: false }, ...changes });
  const out = path.join(work, `${n++}.wav`);
  const r = await tts.make({ text, settings, out, modelDir, cacheDir: path.join(work, 'cache'), languages: kokoro.PRESETS.languages, voices: kokoro.PRESETS.voices });
  return r;
}

test('tags at the ends of the speed slider still make the voice-over', { skip }, async () => {
  for (const [speed, text, preset] of [[2, '[fast]Hello there.[/fast]'], [2, 'Are you ready?', 'layla'], [1.7, 'That was funny [laugh]'], [0.5, '[slow]Hello there.[/slow]']]) {
    await make(text, { speed }, preset);
  }
});

test('the "smooth joins" setting no longer breaks every voice-over', { skip }, async () => {
  await make('Hello there, friend.', { kokoro: { continuous: true } });
});

test('pauses: one at the very start, a negative one, a closing [/pause], and a sigh at a paragraph end', { skip }, async () => {
  const lead = await make('[pause 2s] Hello there.');
  assert.ok(lead.lines[0].t0 >= 2, `the first line waits 2 s (starts at ${lead.lines[0].t0})`);
  const neg = await make('One.\n[pause -3]\nTwo.');
  assert.ok(neg.lines[1].t0 >= neg.lines[0].t1, `no line before the one it follows: ${JSON.stringify(neg.lines)}`);
  const plain = await make('Hello. There.');
  const closed = await make('Hello. [/pause] There.');
  assert.ok(Math.abs(closed.lines[1].t0 - plain.lines[1].t0) < 0.05, '[/pause] adds no pause');
  const para = kokoro.settingsFor('presenter', {}).pauses.paragraph;
  const sigh = await make('Hello. [sigh]\n\nNext paragraph.');
  const noBreak = await make('Hello. [sigh] Next paragraph.');
  assert.ok(sigh.lines[1].t0 - noBreak.lines[1].t0 >= para - 0.05, `a blank line after a sigh still waits the paragraph pause (${sigh.lines[1].t0} vs ${noBreak.lines[1].t0})`);
});

const IC = path.join(__dirname, '..', '..', 'ideas-city-walkthrough', 'out');
test('the voice matches the Ideas City reference sample for sample', { skip: skip || (!fs.existsSync(path.join(IC, 'walkthrough.wav')) && 'no Ideas City reference here') }, async () => {
  const { Kokoro } = require('../lib/kokoro-engine');
  const wav = require('../lib/wav');
  const ref = wav.read(path.join(IC, 'walkthrough.wav')).samples;
  const s = JSON.parse(fs.readFileSync(path.join(IC, 'timings.json'), 'utf8')).sentences[0];
  const k = await Kokoro.load(modelDir);
  const a = wav.quantize16(await k.create(s.text, { voice: 'af_heart', speed: 0.94, lang: 'en-us' }));
  const at = Math.round(s.t0 * 24000);
  let best = Infinity;
  for (let off = -240; off <= 240 && best > 0; off++) {
    let m = 0;
    for (let i = 0; i < a.length && m < best; i++) m = Math.max(m, Math.abs(a[i] - ref[at + off + i]));
    best = Math.min(best, m);
  }
  assert.equal(best, 0, `largest difference ${best}`);
});

test('a [voice] tag that needs a language pack asks for it', () => {
  assert.match(kokoro.errorText('needs-extra:ja'), /Japanese voices need one more download.*Add Japanese/);
});

test('voice names cannot hold brackets (a [voice] tag could not name them)', () => {
  const cb = require('../lib/chatterbox');
  assert.equal(cb.cleanName('Dad [old]'), 'Dad (old)');
});
