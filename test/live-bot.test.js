// "Transcribe as we go" with the bot: the live reader follows audio.part while the meeting records and lets go of it
// before the meeting is processed (on Windows an open file cannot be removed, and the meeting's speaker names were
// lost with it); no ffmpeg is left behind afterwards.
// Run: node --test test/live-bot.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createServer } = require('../server');
const { mockMeet } = require('./mock-meet');

const PORT = 4794;
const post = (p, body) => fetch(`http://127.0.0.1:${PORT}${p}`, { method: 'POST', headers: { 'x-mrb': '1', 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).then((r) => r.json());
const state = () => fetch(`http://127.0.0.1:${PORT}/api/state`).then((r) => r.json());
const followers = (dir) => {
  try {
    return execFileSync('ps', ['-axo', 'pid,command'], { encoding: 'utf8' }).split('\n').filter((l) => l.includes('-follow') && l.includes(dir));
  } catch {
    return [];
  }
};

test('a bot meeting transcribed as it goes ends with its names saved and no ffmpeg left', { timeout: 120000, skip: process.platform === 'win32' && 'ps' }, async (t) => {
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-live-bot-'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-live-bot-prof-'));
  const fs_ = require('fs');
  // record the moment audio.part is removed, and whether a live reader still had it open then
  const unlink = fs_.unlinkSync;
  let openAtRemoval = null;
  fs_.unlinkSync = (f) => {
    if (String(f).endsWith('audio.part')) openAtRemoval = followers(outRoot).length;
    return unlink(f);
  };
  const server = createServer({
    outRoot,
    autoTranscribe: false,
    runOptions: { profile, noOpen: true, previewMs: 1000, pollMs: 500, ...mockMeet({ admitDelayMs: 800 }) },
    whisperDetect: async () => ({ available: true, engine: '/usr/bin/false', device: 'cpu', models: [{ name: 'test', path: '/nonexistent' }] }),
  });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  t.after(async () => {
    fs_.unlinkSync = unlink;
    await new Promise((r) => server.close(r));
    fs.rmSync(outRoot, { recursive: true, force: true });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await post('/api/join', { url: 'https://meet.google.com/abc-defg-hij', live: true });
  let s;
  for (let i = 0; i < 120 && !(s = await state()).current?.status?.match(/recording/); i++) await new Promise((r) => setTimeout(r, 250));
  // the live reader is following audio.part
  for (let i = 0; i < 40 && !followers(outRoot).length; i++) await new Promise((r) => setTimeout(r, 250));
  assert.ok(followers(outRoot).length >= 1, 'the live reader follows audio.part while recording');
  await post('/api/stop');
  for (let i = 0; i < 160 && !['done', 'error'].includes((s = await state()).current?.status); i++) await new Promise((r) => setTimeout(r, 250));
  assert.equal(s.current.status, 'done', s.current.error || '');
  assert.equal(openAtRemoval, 0, 'no live reader had audio.part open when it was removed');
  const dir = path.join(outRoot, s.current.id);
  assert.ok(fs.existsSync(path.join(dir, 'speakers.json')), "Meet's speaker names are saved");
  assert.deepEqual(followers(outRoot), [], 'no ffmpeg left following the meeting');
});
