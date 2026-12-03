// The app's server started by the desktop app ends when the desktop app is gone (crashed or force-quit), instead of
// running on without a window. Run: node --test test/shell-ties.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

test('the server ends when the desktop app that started it is gone', { timeout: 30000, skip: process.platform === 'win32' && 'kill -9 of a parent' }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-tie-'));
  const server = path.join(__dirname, '..', 'server.js');
  // a stand-in for the desktop app: starts the server as the app does, prints its pid, then waits
  const shell = spawn(process.execPath, ['-e', `
    const c = require('child_process').spawn(process.execPath, [${JSON.stringify(server)}, '--no-open'], { env: { ...process.env, PORT: '4788', ECHO_DATA: ${JSON.stringify(data)}, ECHO_NATIVE: '1', ECHO_PACKAGED: '', MRB_NO_AUTO_UPDATE: '1' }, stdio: 'ignore' });
    console.log(c.pid);
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'ignore'] });
  const pid = Number(await new Promise((r) => shell.stdout.once('data', (d) => r(String(d).trim()))));
  for (let i = 0; i < 100 && !(await fetch('http://127.0.0.1:4788/api/state').then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(alive(pid), 'the server runs');
  shell.kill('SIGKILL'); // the desktop app crashes
  for (let i = 0; i < 80 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  const left = alive(pid);
  if (left) process.kill(pid, 'SIGKILL');
  fs.rmSync(data, { recursive: true, force: true });
  assert.equal(left, false, 'the server ended within 8 s');
});
