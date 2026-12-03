// A file that cannot be written (disk full, a folder in the way, no permission) ends as an error message, never as a
// crash of the whole app: the update download, model downloads, and the bot's recording files.
// Run: node --test test/write-errors.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const body = crypto.randomBytes(200000);
let server;
let url;
test.before(async () => {
  server = http.createServer((req, res) => res.end(body));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}/f.bin`;
});
test.after(() => server.close());

test('the update download into a place it cannot write is an error, not a crash', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-werr-'));
  fs.mkdirSync(path.join(dir, 'blocked')); // a folder where the file should go: EISDIR
  const { Updater } = require('../lib/updater');
  const u = new Updater();
  await assert.rejects(u.download(url, { size: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') }, path.join(dir, 'blocked')), /EISDIR|illegal operation/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a model download into a place it cannot write ends in the error status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-werr-'));
  fs.mkdirSync(path.join(dir, 'f.bin.part'));
  const { Download } = require('../lib/download');
  const d = new Download();
  const status = await d.run([{ name: 'f.bin', url, bytes: body.length }], dir);
  assert.equal(status, 'error');
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the bot's recording files report a failed write instead of crashing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-werr-'));
  const { openRecordingFiles } = require('../lib/session');
  const notices = [];
  fs.mkdirSync(path.join(dir, 'audio.part')); // the audio file cannot be opened
  const f = openRecordingFiles(dir, (m) => notices.push(m));
  await new Promise((r) => f.files.audio.stream.write(Buffer.alloc(10), () => r()));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(notices.some((m) => /could not be written/.test(m)), notices.join(' | '));
  f.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('"Sign the bot in" on a computer without Chrome answers plainly and the app keeps running', { timeout: 30000 }, async () => {
  const { spawn } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-nochrome-'));
  // this process sees no Chrome anywhere
  const pre = path.join(dir, 'nochrome.js');
  fs.writeFileSync(pre, "const fs = require('fs'); const real = fs.existsSync; fs.existsSync = (p) => (/chrome|chromium/i.test(String(p)) ? false : real(p));\n");
  const port = 4793;
  const child = spawn(process.execPath, ['-r', pre, path.join(__dirname, '..', 'server.js'), '--no-open'], { env: { ...process.env, PORT: String(port), ECHO_DATA: dir, CHROME_PATH: '/nonexistent/chrome', MRB_NO_AUTO_UPDATE: '1', MRB_BACKGROUND: '1' }, stdio: 'ignore' });
  try {
    for (let i = 0; i < 100; i++) {
      if (await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.ok, () => false)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const r = await fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', headers: { 'x-mrb': '1', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /needs Google Chrome/);
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(child.exitCode, null, 'the server is still running');
    assert.ok(await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.ok));
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
