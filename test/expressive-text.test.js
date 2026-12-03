// Expressive reads only text its model can read: a language it would turn into noise (Chinese characters, Japanese
// kanji) is refused with a plain message and is no longer offered. Needs the Expressive model's tokenizer (skipped
// without it). Run: node --test test/expressive-text.test.js
delete globalThis.Float16Array;
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const cb = require('../lib/chatterbox');

const TOK = cb.DIR + '/multilingual/tokenizer.json';
test('text the Expressive model cannot read is refused, readable languages pass', { skip: !fs.existsSync(TOK) && 'no Expressive model here' }, () => {
  const { Tokenizer } = require('@huggingface/tokenizers');
  const m = cb.model('multilingual');
  m.tok = new Tokenizer(JSON.parse(fs.readFileSync(TOK, 'utf8')), JSON.parse(fs.readFileSync(cb.DIR + '/multilingual/tokenizer_config.json', 'utf8')));
  assert.throws(() => m.ids(cb.tidy('你好，欢迎。这就是我朗读你的稿子时的声音。'), 'zh'), /cannot read this language/);
  assert.throws(() => m.ids(cb.tidy('これが原稿を読むときの私の声です。'), 'ja'), /cannot read this language/);
  for (const lang of ['en', 'ar', 'ru', 'hi', 'ko']) if (cb.CFG.samples[lang]) assert.ok(m.ids(cb.tidy(cb.CFG.samples[lang]), lang).length > 5, lang);
  assert.ok(!cb.CFG.languages.some((l) => ['zh', 'ja'].includes(l.code || l)), 'Chinese and Japanese are not offered for Expressive');
});

test('a ready voice that cannot be prepared says why, instead of reading in another voice under its name', async () => {
  const os = require('os');
  const path = require('path');
  const { execFileSync } = require('child_process');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-ready-'));
  // a fresh process with an empty data folder: the ready voice's reference file does not exist yet
  const out = execFileSync(process.execPath, ['-e', `
    const cb = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'chatterbox'))});
    cb.referenceFor('heart', async () => { throw new Error('The Standard voices are not downloaded yet'); })
      .then((f) => console.log('FILE ' + f), (e) => console.log('ERROR ' + e.message));
  `], { env: { ...process.env, ECHO_DATA: data }, encoding: 'utf8' });
  fs.rmSync(data, { recursive: true, force: true });
  assert.match(out, /^ERROR The Standard voices are not downloaded yet/m);
});
