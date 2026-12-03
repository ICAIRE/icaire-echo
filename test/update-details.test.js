// Details of updates and downloads: handed-over code takes the installed app's packages, a version that could not
// start is not downloaded again, a part file larger than the file is started again, versions are shown whole.
// Run: node --test test/update-details.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, execFile } = require('child_process');

const LIB = path.join(__dirname, '..', 'lib');
const run = (code, env) => execFileSync(process.execPath, ['-e', code], { env: { ...process.env, ...env }, encoding: 'utf8' }).trim();
// (asynchronous: a server in this process must keep answering meanwhile)
const runAsync = (code, env) => new Promise((resolve, reject) => execFile(process.execPath, ['-e', code], { env: { ...process.env, ...env }, encoding: 'utf8' }, (e, out) => (e ? reject(e) : resolve(out.trim()))));

test('handed-over code takes its packages from the installed app, not from a node_modules above the data folder', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-nm-'));
  const pkg = (dir, said) => {
    fs.mkdirSync(path.join(dir, 'pkgx'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pkgx', 'index.js'), `module.exports = ${JSON.stringify(said)};`);
  };
  pkg(path.join(home, 'node_modules'), 'SHADOW'); // a stray ~/node_modules
  const bundled = path.join(home, 'Applications', 'Echo', 'app');
  pkg(path.join(bundled, 'node_modules'), 'INSTALLED');
  fs.writeFileSync(path.join(bundled, 'runtime.json'), JSON.stringify({ version: '1.0.0', runtime: 'r' }));
  const data = path.join(home, 'data');
  const code = path.join(data, 'app', '9.9.9');
  fs.mkdirSync(code, { recursive: true });
  fs.writeFileSync(path.join(code, 'runtime.json'), JSON.stringify({ version: '9.9.9', runtime: 'r' }));
  fs.writeFileSync(path.join(code, 'server.js'), "console.log('loaded ' + require('pkgx'));\n");
  fs.writeFileSync(path.join(data, 'app', 'current.json'), JSON.stringify({ version: '9.9.9' }));
  const out = run(`require(${JSON.stringify(path.join(LIB, 'handoff.js'))}).handOff(${JSON.stringify(bundled)})`, { ECHO_PACKAGED: '1', ECHO_DATA: data, ECHO_APP_ROOT: '', NODE_PATH: '' });
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(out, 'loaded INSTALLED');
});

test('a part file larger than the file is started again instead of failing for ever', async () => {
  const body = Buffer.alloc(100, 7);
  const server = http.createServer((req, res) => res.end(body));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-part-'));
  fs.writeFileSync(path.join(dir, 'f.bin.part'), Buffer.alloc(150));
  const { Download } = require('../lib/download');
  const status = await new Download().run([{ name: 'f.bin', url: `http://127.0.0.1:${server.address().port}/f.bin`, bytes: 100 }], dir);
  server.close();
  const size = fs.existsSync(path.join(dir, 'f.bin')) ? fs.statSync(path.join(dir, 'f.bin')).size : -1;
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(status, 'done');
  assert.equal(size, 100);
});

test('versions are shown whole, and a version that could not start is not downloaded again', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-ver-'));
  const server = http.createServer((req, res) => res.end(JSON.stringify({ tag_name: 'v1.10.10', name: 'x', html_url: 'http://x', assets: [] })));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const feed = `http://127.0.0.1:${server.address().port}/latest`;
  const check = `const { Updater } = require(${JSON.stringify(path.join(LIB, 'updater.js'))}); new Updater().check().then((s) => console.log(JSON.stringify({ status: s.status, latest: s.latest && s.latest.sha })))`;
  try {
    let s = JSON.parse(await runAsync(check, { ECHO_PACKAGED: '1', ECHO_DATA: data, ECHO_UPDATE_FEED: feed }));
    assert.equal(s.latest, 'v1.10.10', 'the whole version');
    assert.equal(s.status, 'available');
    fs.mkdirSync(path.join(data, 'app'), { recursive: true });
    fs.writeFileSync(path.join(data, 'app', 'boot.json'), JSON.stringify({ version: '1.10.10', tries: 2 })); // it could not start
    s = JSON.parse(await runAsync(check, { ECHO_PACKAGED: '1', ECHO_DATA: data, ECHO_UPDATE_FEED: feed }));
    assert.equal(s.status, 'current', 'not offered again');
  } finally {
    server.close();
    fs.rmSync(data, { recursive: true, force: true });
  }
});
