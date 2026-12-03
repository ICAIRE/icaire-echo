// The confirmation pop-up answers only the question it shows. When a second question replaces the first (the
// desktop app's "Quit ICAIRE Echo?" over an open "Delete this recording?"), the first is cancelled, so pressing
// "Quit anyway" can never also delete a recording.
// Run: node --test test/confirm.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright-core');
const { createServer } = require('../server');
const { CHROME } = require('../lib/session');

const PORT = 4795;

test('a second confirmation cancels the first instead of answering both', async (t) => {
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-confirm-'));
  const server = createServer({ outRoot, runOptions: { noOpen: true }, whisperDetect: async () => ({ available: false, reason: 'not in this test', models: [] }) });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(async () => {
    await browser.close();
    await new Promise((r) => server.close(r));
    fs.rmSync(outRoot, { recursive: true, force: true });
  });
  const page = await browser.newPage();
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction(() => typeof window.confirmBox === 'function');
  await page.evaluate(() => {
    window.answers = {};
    window.confirmBox({ title: 'Delete this recording?', text: 'x', ok: 'Delete' }).then((v) => (window.answers.del = v));
    window.confirmBox({ title: 'Quit ICAIRE Echo?', text: 'y', ok: 'Quit anyway' }).then((v) => (window.answers.quit = v));
  });
  assert.equal(await page.textContent('#confirmTitle'), 'Quit ICAIRE Echo?');
  await page.click('#confirmOk');
  await page.waitForFunction(() => 'quit' in window.answers && 'del' in window.answers);
  assert.deepEqual(await page.evaluate(() => window.answers), { del: false, quit: true });
  // and a single question still works as before
  const one = page.evaluate(() => window.confirmBox({ title: 'Remove?', text: 'z', ok: 'Remove' }));
  await page.click('#confirmOk');
  assert.equal(await one, true);
});
