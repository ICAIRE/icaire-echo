// The bot keeps recording through chat text that sounds like a join message, and Stop works even when the Meet page
// has stopped answering. Mock Meet only (Playwright routing), temporary profiles.
// Run: node --test test/bot-edges.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BotRun } = require('../lib/runner');
const { mockMeet } = require('./mock-meet');

const URL = 'https://meet.google.com/abc-defg-hij';
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function bot() {
  const outRoot = tmp('mrb-edge-out-');
  const profile = tmp('mrb-edge-prof-');
  const meeting = mockMeet({ admitDelayMs: 500 });
  let page;
  const run = new BotRun({ url: URL, outRoot, profile, pollMs: 500, previewMs: 1000, ...meeting, setupPage: async (p) => { page = p; await meeting.setupPage(p); } });
  const done = run.run();
  const recording = async () => {
    for (let i = 0; i < 120 && run.status !== 'recording'; i++) await sleep(250);
    assert.equal(run.status, 'recording');
  };
  const cleanup = () => {
    fs.rmSync(outRoot, { recursive: true, force: true });
    fs.rmSync(profile, { recursive: true, force: true });
  };
  return { run, done, recording, page: () => page, cleanup };
}

test('chat text such as "still waiting for the host" does not end the recording', { timeout: 90000 }, async () => {
  const b = bot();
  try {
    await b.recording();
    await b.page().evaluate(() => {
      const d = document.createElement('div');
      d.id = 'chat-preview';
      d.textContent = 'Sara: still waiting for the host to share the slides';
      document.body.appendChild(d);
    });
    await sleep(5000); // longer than the three polls that used to end it
    assert.equal(b.run.status, 'recording', b.run.stopReason || '');
    b.run.stop('test done');
    await b.done;
    assert.equal(b.run.status, 'done');
  } finally {
    b.run.stop('cleanup');
    await b.done.catch(() => {});
    b.cleanup();
  }
});

test('Stop ends the recording even when the Meet page stopped answering', { timeout: 120000 }, async () => {
  const b = bot();
  try {
    await b.recording();
    await sleep(8000); // a few seconds of the meeting reach the disk
    // the page hangs (a busy loop), as a frozen Meet tab would
    b.page().evaluate(() => {
      setTimeout(() => {
        for (;;) {}
      }, 0);
    }).catch(() => {});
    await sleep(1500);
    const t0 = Date.now();
    b.run.stop('stopped from the control panel');
    await b.done;
    assert.ok(Date.now() - t0 < 60000, `ended ${Math.round((Date.now() - t0) / 1000)} s after Stop`);
    assert.equal(b.run.status, 'done', b.run.error || '');
    assert.ok(fs.existsSync(path.join(b.run.outDir, 'audio.wav')), 'what was recorded is saved: ' + JSON.stringify({ files: fs.readdirSync(b.run.outDir).map((f) => [f, fs.statSync(path.join(b.run.outDir, f)).size]), notes: b.run.notes, logs: b.run.logs.slice(-8) }));
  } finally {
    b.run.stop('cleanup');
    await b.done.catch(() => {});
    b.cleanup();
  }
});
