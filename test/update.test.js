// The installed app updating its own code inside the app (lib/updater.js, lib/handoff.js, packaging/release.js).
// An "installed" copy of this repository at version 1.0.0 finds a newer release on a stand-in for GitHub, downloads
// only the app code, restarts (exit code 75) and runs the new code from the data folder; a damaged download is refused,
// and new code that cannot start twice in a row gives way to the installed code.
// Run: node --test test/update.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const VERSION = require('../package.json').version;
const PORT = 4799;
const BASE = `http://127.0.0.1:${PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'echo-update-'));
const bundled = path.join(tmp, 'bundled');
const out = path.join(tmp, 'out');
const data = path.join(tmp, 'data');

// the installed app: the app files as the builds stage them, with this repository's packages, at version 1.0.0
function install() {
  const files = execFileSync('git', ['-C', REPO, 'ls-files'], { encoding: 'utf8' })
    .split('\n')
    .filter((f) => f && !/^(test|packaging|desktop|docs|\.github)\//.test(f) && !/^(TODO|PRODUCT|DESIGN)\.md$/.test(f));
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(bundled, f)), { recursive: true });
    fs.copyFileSync(path.join(REPO, f), path.join(bundled, f));
  }
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(bundled, 'node_modules'));
  execFileSync(process.execPath, [path.join(REPO, 'packaging/release.js'), 'stage', bundled]);
  const old = (f, edit) => fs.writeFileSync(path.join(bundled, f), JSON.stringify(edit(JSON.parse(fs.readFileSync(path.join(bundled, f), 'utf8'))), null, 2));
  old('runtime.json', (j) => ({ ...j, version: '1.0.0' }));
  old('package.json', (j) => ({ ...j, version: '1.0.0' }));
}

// a stand-in for GitHub's latest release, with the update made by packaging/release.js
let feed;
function release() {
  fs.mkdirSync(out, { recursive: true });
  execFileSync(process.execPath, [path.join(REPO, 'packaging/release.js'), 'publish', out]);
  const server = http.createServer((req, res) => {
    if (req.url === '/latest') {
      res.setHeader('content-type', 'application/json');
      const assets = fs.readdirSync(out).map((name) => ({ name, browser_download_url: `http://127.0.0.1:${server.address().port}/files/${name}` }));
      return res.end(JSON.stringify({ tag_name: 'v' + VERSION, name: 'ICAIRE Echo ' + VERSION, published_at: new Date().toISOString(), html_url: 'http://example.invalid/release', assets }));
    }
    const f = path.join(out, decodeURIComponent(req.url.replace(/^\/files\//, '')));
    if (!req.url.startsWith('/files/') || !fs.existsSync(f)) return (res.statusCode = 404), res.end();
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

// the installed server, as the desktop shell starts it
function start() {
  const child = spawn(process.execPath, [path.join(bundled, 'server.js'), '--no-open'], {
    env: { ...process.env, PORT: String(PORT), ECHO_DATA: data, ECHO_PACKAGED: '1', MRB_BACKGROUND: '1', MRB_NO_AUTO_UPDATE: '1', ECHO_UPDATE_FEED: feed, NODE_PATH: '', ECHO_APP_ROOT: '', ECHO_RUN_MAIN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  child.exited = new Promise((r) => child.on('exit', (code) => r(code)));
  child.log = () => log;
  return child;
}
const up = async (child) => {
  for (let i = 0; i < 100; i++) {
    const r = await fetch(BASE + '/api/state').catch(() => null);
    if (r && r.ok) return r.json();
    if (child.exitCode !== null) throw new Error('the server ended: ' + child.log());
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the server did not start: ' + child.log());
};
const post = (p) => fetch(BASE + p, { method: 'POST', headers: { 'x-mrb': '1', 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json());
const stop = async (child) => {
  if (child.exitCode === null) child.kill();
  await child.exited;
};

test('the installed app updates its code inside the app and restarts with it', { timeout: 120000 }, async (t) => {
  let app = { exitCode: 0, exited: Promise.resolve(), kill() {} };
  install();
  const server = await release();
  feed = `http://127.0.0.1:${server.address().port}/latest`;
  t.after(async () => {
    server.close();
    await stop(app); // whatever happened, no server is left running
  });
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'echo-update.json'), 'utf8'));
  assert.equal(manifest.version, VERSION);
  assert.ok(manifest.app.size < 5e6, 'the code alone is a few MB');

  // a damaged download is refused, and nothing is installed
  const zip = path.join(out, manifest.app.name);
  const good = fs.readFileSync(zip);
  fs.writeFileSync(zip, Buffer.concat([good.subarray(0, -10), Buffer.alloc(10)]));
  app = start();
  await up(app);
  let u = await post('/api/update/check');
  assert.equal(u.status, 'available');
  assert.equal(u.current, 'v1.0.0');
  assert.equal(u.kind, 'code');
  assert.equal(u.size, manifest.app.size);
  await post('/api/update/apply');
  for (let i = 0; i < 100 && u.status !== 'error'; i++) {
    await new Promise((r) => setTimeout(r, 100));
    u = (await (await fetch(BASE + '/api/state')).json()).update;
  }
  assert.equal(u.status, 'error');
  assert.match(u.error, /damaged/);
  assert.ok(!fs.existsSync(path.join(data, 'app', 'current.json')));
  fs.writeFileSync(zip, good);

  // a recording started before the download ends finishes first: no restart while it runs
  u = await post('/api/update/apply');
  assert.equal(u.status, 'updating');
  const rec = await fetch(BASE + '/api/local/start', { method: 'POST', headers: { 'x-mrb': '1', 'content-type': 'application/json' }, body: JSON.stringify({ mime: 'audio/webm' }) }).then((r) => r.json());
  assert.ok(rec.id, JSON.stringify(rec));
  for (let i = 0; i < 100 && u.status !== 'updated'; i++) {
    await new Promise((r) => setTimeout(r, 100));
    u = (await (await fetch(BASE + '/api/state')).json()).update;
  }
  assert.equal(u.status, 'updated');
  await new Promise((r) => setTimeout(r, 4000));
  assert.equal(app.exitCode, null, 'no restart while the recording runs');
  // the recording ends (nothing was recorded: its empty folder goes), then the server restarts with exit code 75
  await fetch(BASE + `/api/local/${rec.id}/finish`, { method: 'POST', headers: { 'x-mrb': '1', 'content-type': 'application/json' }, body: JSON.stringify({ durationMs: 0 }) });
  assert.equal(await app.exited, 75, app.log());
  assert.ok(fs.existsSync(path.join(data, 'app', VERSION, 'server.js')));
  assert.deepEqual(fs.readdirSync(path.join(data, 'app')).filter((n) => /^download|\.part$/.test(n)), []);

  // the next start runs the new code, with the installed app's packages
  app = start();
  await up(app);
  u = await post('/api/update/check');
  assert.equal(u.current, 'v' + VERSION);
  assert.equal(u.status, 'current');
  assert.ok(fs.existsSync(path.join(data, 'app', 'boot.json')), 'a start counts until the app has stayed up or ended cleanly');
  const page = await (await fetch(BASE + '/')).text();
  assert.equal(page, fs.readFileSync(path.join(data, 'app', VERSION, 'ui', 'index.html'), 'utf8'));
  await post('/api/quit');
  assert.equal(await app.exited, 0);
  assert.ok(!fs.existsSync(path.join(data, 'app', 'boot.json')), 'a clean quit clears the count of failed starts');

  // new code that crashes soon after it starts (after it is listening) also counts as a failed start
  const goodServer = fs.readFileSync(path.join(data, "app", VERSION, "server.js"));
  fs.appendFileSync(path.join(data, 'app', VERSION, 'server.js'), "\nif (process.env.ECHO_APP_ROOT) setTimeout(() => { throw new Error('late crash on purpose'); }, 1500);\n");
  for (let i = 0; i < 2; i++) {
    app = start();
    await up(app);
    assert.equal(await app.exited, 1);
  }
  app = start();
  await up(app);
  u = await post('/api/update/check');
  assert.equal(u.current, 'v1.0.0', 'after two crashes the installed code runs');
  await stop(app);
  fs.writeFileSync(path.join(data, "app", VERSION, "server.js"), goodServer);
  fs.rmSync(path.join(data, 'app', 'boot.json'), { force: true });

  // new code that cannot start: after two tries the installed code runs again
  fs.writeFileSync(path.join(data, 'app', VERSION, 'server.js'), "throw new Error('broken on purpose');\n");
  for (let i = 0; i < 2; i++) {
    app = start();
    assert.notEqual(await app.exited, 0);
    assert.match(app.log(), /broken on purpose/);
  }
  app = start();
  await up(app);
  u = await post('/api/update/check');
  assert.equal(u.current, 'v1.0.0');
  assert.equal(u.status, 'current', 'the version that could not start is not offered again (the next release is)');
  await stop(app);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
