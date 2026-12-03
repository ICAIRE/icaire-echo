// Transcripts are never lost to an upload, a rename or a busy transcriber, and a too-large upload gets its plain
// answer: a wrong file does not replace the transcriber's output, a rename keeps an uploaded transcript, the
// transcript at the end of a meeting waits for the one being made instead of being dropped.
// Run: node --test test/transcripts.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ffmpeg = require('ffmpeg-static');
const { createServer } = require('../server');
const wav = require('../lib/wav');

const PORT = 4790;
const BASE = `http://127.0.0.1:${PORT}`;
const post = (p, body) => fetch(BASE + p, { method: 'POST', headers: { 'x-mrb': '1', 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).then(async (r) => ({ status: r.status, body: await r.json() }));
const state = () => fetch(BASE + '/api/state').then((r) => r.json());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let outRoot;
let server;
let work;
test.before(async () => {
  outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-tx-'));
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-tx-work-'));
  // a stand-in transcriber: slow, then fails (enough to keep the transcriber busy)
  const engine = path.join(work, 'fake-whisper.sh');
  fs.writeFileSync(engine, '#!/bin/sh\nsleep 4\nexit 1\n', { mode: 0o755 });
  const W = { available: true, engine, device: 'cpu', models: [{ name: 'base', path: path.join(work, 'model.bin') }] };
  server = createServer({ outRoot, runOptions: { noOpen: true }, whisperDetect: async () => W });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
});
test.after(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(outRoot, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

function recording(id, { whisper = true } = {}) {
  const dir = path.join(outRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  wav.write16(path.join(dir, 'audio.wav'), new Float32Array(16000 * 3), 16000);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ kind: 'meeting', participants: { p1: ['Speaker 1'] } }));
  fs.writeFileSync(path.join(dir, 'speakers.json'), JSON.stringify({ segments: [{ start: 0, end: 3, speaker: 'Speaker 1', pid: 'p1' }] }));
  if (whisper) fs.writeFileSync(path.join(dir, 'whisper.json'), JSON.stringify({ segments: [{ start: 0, end: 2, text: ' hello there' }] }));
  return dir;
}

test('a wrong upload does not replace the transcriber output, and renaming still works', async () => {
  const dir = recording('2026-12-01-09-00-00');
  const before = fs.readFileSync(path.join(dir, 'whisper.json'), 'utf8');
  const r = await post('/api/merge/2026-12-01-09-00-00', { filename: 'wrong.json', content: 'oops, wrong file' });
  assert.equal(r.status, 400);
  assert.equal(fs.readFileSync(path.join(dir, 'whisper.json'), 'utf8'), before, 'whisper.json is untouched');
  assert.equal((await post('/api/rename/2026-12-01-09-00-00', { from: 'Speaker 1', to: 'Anna' })).status, 200);
  assert.match(fs.readFileSync(path.join(dir, 'transcript.txt'), 'utf8'), /Anna: hello there/);
});

test('a rename keeps the transcript that was uploaded', async () => {
  const dir = recording('2026-12-01-10-00-00');
  const srt = '1\n00:00:00,000 --> 00:00:02,000\nuploaded words\n';
  assert.equal((await post('/api/merge/2026-12-01-10-00-00', { filename: 'mine.srt', content: srt })).status, 200);
  assert.equal((await post('/api/rename/2026-12-01-10-00-00', { from: 'Speaker 1', to: 'Haider' })).status, 200);
  assert.match(fs.readFileSync(path.join(dir, 'transcript.txt'), 'utf8'), /Haider: uploaded words/);
});

test('a too-large upload gets its plain answer, not a broken connection', async () => {
  const r = await fetch(`${BASE}/api/expressive/voices?name=Big&consent=1`, { method: 'POST', headers: { 'x-mrb': '1', 'content-type': 'application/octet-stream' }, body: Buffer.alloc(61 * 1048576) });
  assert.equal(r.status, 413);
  assert.match((await r.json()).error, /too large/);
});

const HAS_SAY = process.platform === 'darwin' && spawnSync('which', ['say']).status === 0;
test('the transcript at the end of a recording waits for the one being made', { timeout: 60000, skip: !HAS_SAY && 'needs macOS say for speech' }, async () => {
  const dir = recording('2026-12-01-11-00-00');
  // speech, so the transcriber has something to do (and stays busy)
  const aiff = path.join(work, 'speech.aiff');
  spawnSync('say', ['-o', aiff, 'This is the first recording. It has a few sentences of speech so that it takes a little while to transcribe.']);
  spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', aiff, '-ar', '16000', '-ac', '1', path.join(dir, 'audio.wav')]);
  assert.equal((await post('/api/transcribe/2026-12-01-11-00-00')).status, 200); // busy for ~4 s
  // a recording on this computer ends meanwhile
  const { body: b } = await post('/api/local/start', { mime: 'audio/webm', people: 1 });
  const webm = path.join(work, 'b.webm');
  spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2', '-c:a', 'libopus', webm]);
  await fetch(`${BASE}/api/local/${b.id}/chunk`, { method: 'POST', headers: { 'x-mrb': '1', 'content-type': 'application/octet-stream' }, body: fs.readFileSync(webm) });
  const fin = await post(`/api/local/${b.id}/finish`, { durationMs: 2000 });
  assert.equal(fin.status, 200);
  assert.equal(fin.body.transcribe.status, 'queued');
  assert.deepEqual((await state()).transcribeWaiting, [b.id]);
  // when the first ends, the waiting one starts
  let s;
  for (let i = 0; i < 80; i++) {
    s = await state();
    if (s.transcribe && s.transcribe.id === b.id) break;
    await sleep(250);
  }
  assert.equal(s.transcribe.id, b.id, 'its transcription started');
  assert.deepEqual(s.transcribeWaiting, []);
});
