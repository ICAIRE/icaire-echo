// Recordings are never lost or mislabelled around the edges: quitting while one is being saved, a microphone that
// gave nothing, a title typed while recording, a crash mid-recording (rescued with what was said at the start), a
// meeting the bot was recording when the app was cut off, and a folder another copy of the app is still writing.
// Run: node --test test/recording-safety.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const ffmpeg = require('ffmpeg-static');
const wav = require('../lib/wav');
const { createServer } = require('../server');

let PORT = 4792; // each test its own port: a connection kept open from one never reaches the next
let BASE = `http://127.0.0.1:${PORT}`;
const usePort = (p) => {
  PORT = p;
  BASE = `http://127.0.0.1:${PORT}`;
};
const post = (p, body) => fetch(BASE + p, { method: 'POST', headers: { 'x-mrb': '1', 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).then(async (r) => ({ status: r.status, body: await r.json() }));
const noWhisper = async () => ({ available: false, reason: 'not in this test', models: [] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tone = (sec, rate = 48000) => Float32Array.from({ length: rate * sec }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 300 * i) / rate));
const DEAD = 999999; // a process id that is not running
// the app must not quit in these tests (the old code quit while a recording was being saved)
let quitAsked = null;
process.exit = (code) => {
  quitAsked = code;
};

async function serve(outRoot) {
  const server = createServer({ outRoot, runOptions: { noOpen: true }, whisperDetect: noWhisper });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  return server;
}
const close = (server) => new Promise((r) => server.close(r));

test('while a recording is being saved, Quit and Delete wait; a microphone that gave nothing keeps the call; End brings the title', async () => {
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-safe-'));
  const server = await serve(outRoot);
  try {
    // a long native recording: the mix takes a while
    let { body: a } = await post('/api/local/start', { native: true, source: 'microphone+computer' });
    wav.writeFloat(path.join(a.dir, 'mic.wav'), tone(240), 48000);
    wav.writeFloat(path.join(a.dir, 'system.wav'), tone(240), 48000);
    const finishing = post(`/api/local/${a.id}/finish`, { durationMs: 240000, transcribe: false, title: 'Board sync' });
    await sleep(150);
    const [quit, del] = await Promise.all([post('/api/quit'), post(`/api/rec-delete/${a.id}`)]);
    assert.equal(quit.status, 409, 'Quit waits while it is saved');
    assert.equal(del.status, 409, 'Delete waits while it is saved');
    await sleep(500);
    assert.equal(quitAsked, null, 'the app did not quit');
    const done = await finishing;
    assert.equal(done.status, 200);
    const meta = JSON.parse(fs.readFileSync(path.join(a.dir, 'meta.json'), 'utf8'));
    assert.equal(meta.title, 'Board sync', 'the title typed while it recorded is saved');
    assert.ok(!meta.inProgress && !fs.existsSync(path.join(a.dir, 'recording.lock')));

    // the microphone gave nothing (a header only), the call was recorded: the call is kept
    ({ body: a } = await post('/api/local/start', { native: true, source: 'microphone+computer' }));
    wav.writeFloat(path.join(a.dir, 'mic.wav'), new Float32Array(0), 48000);
    wav.writeFloat(path.join(a.dir, 'system.wav'), tone(3), 48000);
    const r = await post(`/api/local/${a.id}/finish`, { durationMs: 3000, transcribe: false });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(fs.existsSync(path.join(a.dir, 'audio.wav')), 'the call sound became audio.wav');
  } finally {
    await close(server);
    fs.rmSync(outRoot, { recursive: true, force: true });
  }
});

test('the rescue at start keeps what was said at the start, processes a cut-off meeting, and leaves a folder in use alone', { timeout: 60000 }, async () => {
  usePort(4791);
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-rescue-'));
  // 1. a recording on this computer cut off mid-way (its app died): title and people were said at the start
  const webm = path.join(os.tmpdir(), `mrb-rescue-${process.pid}.webm`);
  spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=3', '-c:a', 'libopus', webm]);
  let server = await serve(outRoot);
  let a;
  try {
    ({ body: a } = await post('/api/local/start', { title: 'Weekly sync', people: 1, mime: 'audio/webm' }));
    await fetch(`${BASE}/api/local/${a.id}/chunk`, { method: 'POST', headers: { 'x-mrb': '1', 'content-type': 'application/octet-stream' }, body: fs.readFileSync(webm) });
  } finally {
    await close(server);
  }
  fs.writeFileSync(path.join(a.dir, 'recording.lock'), JSON.stringify({ pids: [DEAD] })); // its app is gone

  // 2. a meeting the bot was recording when the app was cut off
  const botDir = path.join(outRoot, '2026-12-01-10-00-00');
  fs.mkdirSync(botDir);
  fs.copyFileSync(webm, path.join(botDir, 'audio.part'));
  fs.writeFileSync(path.join(botDir, 'events.ndjson'), '');
  fs.writeFileSync(path.join(botDir, 'meeting.json'), JSON.stringify({ meetUrl: 'https://meet.google.com/abc-defg-hij', botName: 'Recorder', title: 'Planning' }));
  fs.writeFileSync(path.join(botDir, 'names.json'), JSON.stringify({ names: { p1: ['Alice'] }, nameHistory: [] }));
  fs.writeFileSync(path.join(botDir, 'recording.lock'), JSON.stringify({ pids: [DEAD] }));

  // 3. a folder another copy of the app is still writing
  const busyDir = path.join(outRoot, '2026-12-01-11-00-00');
  fs.mkdirSync(busyDir);
  fs.copyFileSync(webm, path.join(busyDir, 'audio.part'));
  const writer = spawn(process.platform === 'win32' ? 'timeout' : 'sleep', ['30'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(busyDir, 'recording.lock'), JSON.stringify({ pids: [writer.pid] }));

  server = await serve(outRoot);
  try {
    await sleep(5000); // the rescue runs 1.5 s after the start
    const meta = JSON.parse(fs.readFileSync(path.join(a.dir, 'meta.json'), 'utf8'));
    assert.equal(meta.title, 'Weekly sync');
    assert.equal(meta.people, 1);
    assert.equal(meta.rescued, true);
    assert.ok(!meta.inProgress);
    assert.ok(fs.existsSync(path.join(a.dir, 'audio.wav')));

    const botMeta = JSON.parse(fs.readFileSync(path.join(botDir, 'meta.json'), 'utf8'));
    assert.equal(botMeta.meetUrl, 'https://meet.google.com/abc-defg-hij', 'still a meeting, with its link');
    assert.equal(botMeta.title, 'Planning');
    assert.deepEqual(botMeta.participants, { p1: ['Alice'] }, "Meet's names are kept");
    assert.notEqual(botMeta.kind, 'local');
    assert.ok(fs.existsSync(path.join(botDir, 'audio.wav')) && fs.existsSync(path.join(botDir, 'speakers.json')));

    assert.ok(fs.existsSync(path.join(busyDir, 'audio.part')), 'a folder another app is writing is left alone');
    assert.ok(!fs.existsSync(path.join(busyDir, 'audio.wav')));
  } finally {
    writer.kill();
    await close(server);
    fs.rmSync(outRoot, { recursive: true, force: true });
    fs.rmSync(webm, { force: true });
  }
});
