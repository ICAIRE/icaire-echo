// Keeping the app up to date from GitHub (github.com/ICAIRE/icaire-echo).
//
// The installed app (Mac and Windows) updates itself from the latest release, inside the app:
//  - usually only its own code changed: it downloads that (a few MB, the release's "-app.zip"), unpacks it into the
//    data folder and restarts with it (lib/handoff.js hands over to it; the installed app is not touched);
//  - when the engines changed too (Node, the packages, the transcriber, the desktop shell: packaging/release.js
//    compares their fingerprint), it downloads the full installer for this computer and puts it in place itself:
//    on a Mac the new app replaces this one when it closes, on Windows the installer runs quietly; then it reopens.
// Every download is checked against the size and sha256 in the release's echo-update.json.
//
// A copy made with git is updated with `git pull --ff-only`; a copy from a downloaded zip gets the new version's
// files written over its own. Your recordings, voice-overs, models and the bot's sign-in are never touched.
// After an update of the code the server exits with RESTART_CODE and the launcher (or the desktop shell) starts it
// again.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const { unzip } = require('./archive');

const ROOT = path.join(__dirname, '..');
const REPO = process.env.MRB_UPDATE_REPO || 'ICAIRE/icaire-echo';
const { PACKAGED, DATA } = require('./paths');
const crypto = require('crypto');
const UPDATES = path.join(DATA, 'app'); // downloaded versions of the code (lib/handoff.js)
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
// the engines this code runs on (packaging/release.js writes runtime.json into every build and code package)
const localRuntime = () => (readJson(path.join(ROOT, 'runtime.json')) || {}).runtime || null;
const PLATFORM = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : null;
const VERSION = require('../package.json').version;
const openUrl = (u) => require('child_process').spawn(process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open', process.platform === 'win32' ? ['/c', 'start', '', u] : [u], { detached: true, stdio: 'ignore' }).unref();
// "1.2.10" is newer than "1.2.9"
const newer = (a, b) => {
  const p = (v) => String(v).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
const BRANCH = 'main';
const RESTART_CODE = 75;
const VERSION_FILE = path.join(ROOT, '.mrb-version.json');
// folders that are yours, not the app's
const KEEP = new Set(['models', 'recordings', 'voiceovers', 'bot-profile', 'node_modules', '.git']);
const EVERY = 6 * 3600 * 1000;

const git = (args) =>
  new Promise((resolve) => execFile('git', args, { cwd: ROOT, windowsHide: true, encoding: 'utf8', timeout: 120000 }, (err, stdout, stderr) => resolve({ ok: !err, out: (stdout || '').trim(), err: (stderr || '').trim() })));
const isGit = () => fs.existsSync(path.join(ROOT, '.git'));

function readVersion() {
  try { return JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8')); } catch { return {}; }
}

async function current() {
  // the installed app is a version, not a copy of the code
  if (PACKAGED) return { mode: 'app', sha: 'v' + VERSION };
  if (isGit()) {
    const r = await git(['rev-parse', 'HEAD']);
    if (r.ok) return { mode: 'git', sha: r.out };
  }
  return { mode: 'zip', sha: readVersion().sha || null };
}

async function latest() {
  if (PACKAGED) {
    // ECHO_UPDATE_FEED: a stand-in for the latest release, for testing the update (test/update.test.js)
    const r = await fetch(process.env.ECHO_UPDATE_FEED || `https://api.github.com/repos/${REPO}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'icaire-echo-updater' }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(r.status === 404 ? 'No release has been published yet.' : `GitHub answered ${r.status}.`);
    const j = await r.json();
    const urlOf = (name) => name && ((j.assets || []).find((a) => a.name === name) || {}).browser_download_url;
    // what the release offers for an update inside the app (older releases have no manifest: the download page)
    let manifest = null;
    const m = urlOf('echo-update.json');
    if (m) {
      const mr = await fetch(m, { headers: { 'user-agent': 'icaire-echo-updater' }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
      if (mr.ok) manifest = await mr.json();
    }
    const urls = manifest ? { app: urlOf(manifest.app && manifest.app.name), mac: urlOf(manifest.mac && manifest.mac.name), windows: urlOf(manifest.windows && manifest.windows.name) } : {};
    return { sha: j.tag_name, date: j.published_at, message: j.name || j.tag_name, url: j.html_url, manifest, urls };
  }
  const res = await fetch(`https://api.github.com/repos/${REPO}/commits/${BRANCH}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'meet-recorder-updater' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(res.status === 404 ? 'The update page was not found.' : `GitHub answered ${res.status}.`);
  const j = await res.json();
  return { sha: j.sha, date: j.commit && j.commit.committer && j.commit.committer.date, message: ((j.commit && j.commit.message) || '').split('\n')[0] };
}

// is this git copy behind main (latest is a later commit on the same line)? fetched first, so git knows that commit
async function behind(latestSha) {
  await git(['fetch', '--quiet', 'origin', BRANCH]);
  const r = await git(['merge-base', '--is-ancestor', 'HEAD', latestSha]);
  return r.ok;
}
const lockHash = () => {
  try { return crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'package-lock.json'))).digest('hex'); } catch { return null; }
};
// npm ci in a copy run from its own folder (the installed app's packages come with the app)
function installPackages() {
  return new Promise((resolve, reject) => {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    execFile(npm, ['ci', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: ROOT, timeout: 15 * 60 * 1000, windowsHide: true, shell: process.platform === 'win32' }, (err, _o, stderr) =>
      err ? reject(new Error('the new packages could not be installed: ' + String(stderr || err.message).trim().split('\n').pop())) : resolve()
    );
  });
}

// the downloaded version that failed to start twice (lib/handoff.js), if any
const failedVersion = () => {
  const boot = readJson(path.join(UPDATES, 'boot.json')) || {};
  return boot.tries >= 2 ? boot.version : null;
};

// the version of the code downloaded for the next start, if any
const downloaded = () => {
  const c = readJson(path.join(UPDATES, 'current.json'));
  if (!c || !c.version || !fs.existsSync(path.join(UPDATES, c.version, 'server.js'))) return null;
  const boot = readJson(path.join(UPDATES, 'boot.json')) || {};
  return boot.version === c.version && boot.tries >= 2 ? null : c.version; // it could not start: download it again
};

// the installed app, when this copy can replace it: the .app bundle on a Mac, the app's .exe on Windows
function installTarget() {
  if (!PACKAGED) return null;
  const node = process.execPath; // .../ICAIRE Echo.app/Contents/Resources/stage/node, or ...\\stage\\node.exe
  let target = null;
  if (PLATFORM === 'mac') {
    const i = node.indexOf('.app/');
    target = i > 0 ? node.slice(0, i + 4) : null;
  } else if (PLATFORM === 'windows') {
    const dir = path.dirname(path.dirname(node));
    try {
      const exe = fs.readdirSync(dir).find((n) => /\.exe$/i.test(n) && !/^uninstall/i.test(n));
      target = exe ? path.join(dir, exe) : null;
    } catch {}
  }
  if (!target || target.startsWith('/Volumes/')) return null; // opened from the disk image: install it first
  try {
    fs.accessSync(path.dirname(target), fs.constants.W_OK);
    return target;
  } catch {
    return null;
  }
}

class Updater extends EventEmitter {
  constructor() {
    super();
    this.status = 'idle'; // idle | checking | current | available | updating | updated | error
    this.current = null;
    this.latest = null;
    this.error = null;
    this.checkedAt = null;
  }
  snapshot() {
    const plan = PACKAGED && this.latest ? this.plan() : null;
    const short = (sha) => (/^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 7) : sha); // a commit is shortened, a version never
    return { packaged: PACKAGED, status: this.status, current: this.current && this.current.sha && short(this.current.sha), latest: this.latest && { sha: short(this.latest.sha), date: this.latest.date, message: this.latest.message }, kind: plan && plan.kind, size: plan && plan.size, progress: this.progress || null, error: this.error, checkedAt: this.checkedAt };
  }
  set(f) {
    Object.assign(this, f);
    this.emit('update', this.snapshot());
  }
  get busy() {
    return this.status === 'checking' || this.status === 'updating' || this.status === 'installing';
  }

  // the installed app: the code alone when the engines are the same, else the installer for this computer, else
  // (an older release, an unknown computer, an app folder it cannot write to) the download page
  plan() {
    const m = this.latest && this.latest.manifest;
    const urls = (this.latest && this.latest.urls) || {};
    if (m && m.app && urls.app && localRuntime() && m.runtime === localRuntime()) return { kind: 'code', size: m.app.size, asset: m.app, url: urls.app };
    if (m && PLATFORM && m[PLATFORM] && urls[PLATFORM] && installTarget()) return { kind: 'full', size: m[PLATFORM].size, asset: m[PLATFORM], url: urls[PLATFORM] };
    return { kind: 'page', size: null };
  }

  // a download checked against its size and sha256, with progress for the panel
  async download(url, asset, dest) {
    const res = await fetch(url, { headers: { 'user-agent': 'icaire-echo-updater' }, redirect: 'follow', signal: AbortSignal.timeout(30 * 60 * 1000) });
    if (!res.ok || !res.body) throw new Error(`the download answered ${res.status}`);
    const h = crypto.createHash('sha256');
    const out = require('./download').fileWriter(dest);
    let got = 0;
    let last = 0;
    try {
      for await (const chunk of res.body) {
        h.update(chunk);
        got += chunk.length;
        await out.write(chunk);
        if (Date.now() - last > 300) {
          last = Date.now();
          this.set({ progress: { got, total: asset.size } });
        }
      }
    } finally {
      await out.close();
    }
    if (got !== asset.size || h.digest('hex') !== asset.sha256) {
      fs.rmSync(dest, { force: true });
      throw new Error('the download arrived damaged. Try again.');
    }
    this.set({ progress: { got, total: asset.size } });
  }

  // the new code beside the data, for lib/handoff.js to run from the next start
  async installCode(plan) {
    const m = this.latest.manifest;
    fs.mkdirSync(UPDATES, { recursive: true });
    const file = path.join(UPDATES, `download-${m.version}.zip`);
    await this.download(plan.url, plan.asset, file);
    const entries = unzip(fs.readFileSync(file));
    fs.rmSync(file, { force: true });
    const part = path.join(UPDATES, m.version + '.part');
    fs.rmSync(part, { recursive: true, force: true });
    for (const [name, data] of Object.entries(entries)) {
      const rel = path.normalize(name);
      if (!name || name.endsWith('/') || path.isAbsolute(rel) || rel.split(path.sep).includes('..')) continue;
      fs.mkdirSync(path.dirname(path.join(part, rel)), { recursive: true });
      fs.writeFileSync(path.join(part, rel), data);
    }
    const rt = readJson(path.join(part, 'runtime.json')) || {};
    if (!fs.existsSync(path.join(part, 'server.js')) || rt.runtime !== localRuntime() || rt.version !== m.version) {
      fs.rmSync(part, { recursive: true, force: true });
      throw new Error('the update was not a complete copy of the app');
    }
    const dir = path.join(UPDATES, m.version);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(part, dir);
    fs.writeFileSync(path.join(UPDATES, 'current.json'), JSON.stringify({ version: m.version, at: new Date().toISOString() }));
    fs.rmSync(path.join(UPDATES, 'boot.json'), { force: true });
    // older downloaded versions go, except the one running now (its files may still be read until the restart)
    const running = process.env.ECHO_APP_ROOT && path.basename(process.env.ECHO_APP_ROOT);
    for (const d of fs.readdirSync(UPDATES)) if (/^\d+\.\d+\.\d+$/.test(d) && d !== m.version && d !== running) fs.rmSync(path.join(UPDATES, d), { recursive: true, force: true });
  }

  // the whole app, put in place by a small helper once this app has closed; then it opens again
  async installFull(plan) {
    const m = this.latest.manifest;
    const target = installTarget();
    fs.mkdirSync(UPDATES, { recursive: true });
    const file = path.join(UPDATES, plan.asset.name);
    await this.download(plan.url, plan.asset, file);
    const shell = process.ppid; // the desktop shell: the helper waits for it to close
    if (PLATFORM === 'mac') {
      const { execFileSync } = require('child_process');
      const mnt = fs.mkdtempSync(path.join(require('os').tmpdir(), 'echo-update-'));
      execFileSync('hdiutil', ['attach', '-nobrowse', '-noautoopen', '-readonly', '-mountpoint', mnt, file], { timeout: 120000 });
      const fresh = path.join(path.dirname(target), '.' + path.basename(target) + '.new');
      try {
        const app = fs.readdirSync(mnt).find((n) => n.endsWith('.app'));
        if (!app) throw new Error('the download held no app');
        fs.rmSync(fresh, { recursive: true, force: true });
        execFileSync('ditto', [path.join(mnt, app), fresh], { timeout: 300000 });
      } finally {
        try { execFileSync('hdiutil', ['detach', mnt, '-quiet'], { timeout: 60000 }); } catch {}
        fs.rmSync(file, { force: true });
      }
      const q = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
      const script = path.join(UPDATES, 'install.sh');
      fs.writeFileSync(script, [
        '#!/bin/sh',
        `while kill -0 ${shell} 2>/dev/null; do sleep 0.5; done`,
        `rm -rf ${q(target + '.old')}`,
        // the old app goes aside, the new one takes its place; if that fails the old one comes back
        `if mv ${q(target)} ${q(target + '.old')}; then`,
        `  if mv ${q(fresh)} ${q(target)}; then rm -rf ${q(target + '.old')}; else mv ${q(target + '.old')} ${q(target)}; fi`,
        'fi',
        `rm -rf ${q(fresh)}`,
        `open ${q(target)}`,
        'rm -f "$0"',
      ].join('\n') + '\n');
      require('child_process').spawn('/bin/sh', [script], { detached: true, stdio: 'ignore' }).unref();
    } else if (PLATFORM === 'windows') {
      // The paths reach the script through its environment: cmd.exe reads a script's text in the old code page and
      // expands %, so a user name in Arabic (or with a %) garbled them and the installer never ran. The app is
      // started again without this copy's hand-over settings (ECHO_APP_ROOT and the rest), as if opened anew.
      const script = path.join(UPDATES, 'install.cmd');
      fs.writeFileSync(script, [
        '@echo off',
        ':wait',
        `tasklist /FI "PID eq ${shell}" 2>nul | find "${shell}" >nul && (ping -n 2 127.0.0.1 >nul & goto wait)`,
        '"%ECHO_INSTALLER%" /S',
        'del "%ECHO_INSTALLER%"',
        'start "" "%ECHO_TARGET%"',
        '(goto) 2>nul & del "%~f0"',
      ].join('\r\n') + '\r\n');
      const env = { ...process.env, ECHO_INSTALLER: file, ECHO_TARGET: target };
      for (const k of ['ECHO_APP_ROOT', 'ECHO_BUNDLED_ROOT', 'ECHO_RUN_MAIN', 'NODE_PATH', 'WHISPER_CPP', 'ECHO_DATA', 'ECHO_PACKAGED', 'ECHO_NATIVE', 'MRB_BACKGROUND', 'PORT']) delete env[k];
      require('child_process').spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true, env }).unref();
    }
    return m.version;
  }

  // quiet: an automatic check; without a connection it leaves the panel as it was (the app works offline)
  async check({ quiet = false } = {}) {
    if (this.busy) return this.snapshot();
    const before = this.status;
    if (!quiet) this.set({ status: 'checking', error: null });
    try {
      const [cur, lat] = await Promise.all([current(), latest()]);
      let status = (PACKAGED ? !newer(lat.sha, cur.sha) : cur.sha === lat.sha) ? 'current' : 'available';
      // a git copy: only a copy BEHIND main has an update (one ahead of it, or apart from it, is a developer's)
      if (status === 'available' && cur.mode === 'git' && !(await behind(lat.sha))) status = 'current';
      // the new code is already downloaded: it runs from the next start
      if (status === 'available' && PACKAGED && downloaded() === lat.sha.replace(/^v/, '')) status = 'ready';
      // that same version could not start here (twice): it is not downloaded again; the next release is
      if (status === 'available' && PACKAGED && failedVersion() === lat.sha.replace(/^v/, '')) status = 'current';
      this.set({ current: cur, latest: lat, checkedAt: new Date().toISOString(), status, error: null });
    } catch (e) {
      const offline = /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|timeout|aborted/i.test(`${e.message} ${e.cause && e.cause.code}`);
      if (quiet) this.set({ status: before === 'checking' ? 'idle' : before });
      else this.set({ status: 'error', error: offline ? 'No internet connection. Everything else works offline.' : 'Could not check for updates: ' + e.message });
    }
    return this.snapshot();
  }

  // a copy with changes of its own is a developer's: it is never updated automatically
  async locallyChanged() {
    if (!isGit()) return false;
    const r = await git(['status', '--porcelain', '--untracked-files=no']);
    return !r.ok || !!r.out;
  }

  // later: download the new code now, run it from the next start (the automatic update: nothing you are doing in the
  // window is interrupted). A click on "Restart now" then restarts with it.
  async apply({ later = false } = {}) {
    if (this.busy) return this.snapshot();
    if (this.status === 'ready') {
      this.set({ status: 'updated' });
      this.emit('restart');
      return this.snapshot();
    }
    if (!this.latest || this.status !== 'available') await this.check();
    if (this.status === 'ready') return later ? this.snapshot() : this.apply();
    if (this.status !== 'available') return this.snapshot();
    // the installed app updates itself in the background; the panel follows the progress
    if (this.current.mode === 'app') {
      const plan = this.plan();
      if (plan.kind === 'page') {
        if (this.latest.url) openUrl(this.latest.url);
        return this.snapshot();
      }
      this.set({ status: 'updating', error: null, progress: { got: 0, total: plan.size } });
      (async () => {
        try {
          if (plan.kind === 'code') {
            await this.installCode(plan);
            this.set({ status: later ? 'ready' : 'updated', progress: null });
            if (!later) this.emit('restart');
          } else {
            await this.installFull(plan);
            this.set({ status: 'installing', progress: null });
            this.emit('quit');
          }
        } catch (e) {
          this.set({ status: 'error', progress: null, error: 'The update stopped: ' + e.message });
        }
      })();
      return this.snapshot();
    }
    this.set({ status: 'updating', error: null });
    try {
      const lockBefore = lockHash();
      if (this.current.mode === 'git') {
        if (await this.locallyChanged()) throw new Error('this copy has changes of its own. Update it with git.');
        const head = (await git(['rev-parse', 'HEAD'])).out;
        const r = await git(['pull', '--ff-only', 'origin', BRANCH]);
        if (!r.ok) throw new Error(r.err.split('\n').pop() || 'git pull failed');
        // nothing came in: not an update, and no restart
        if ((await git(['rev-parse', 'HEAD'])).out === head) {
          this.set({ status: 'current' });
          return this.snapshot();
        }
      } else await this.applyZip();
      // the new version needs other packages: install them before it runs
      if (lockHash() !== lockBefore) await installPackages();
      this.set({ status: 'updated' });
    } catch (e) {
      this.set({ status: 'error', error: 'The update stopped: ' + e.message });
    }
    return this.snapshot();
  }

  async applyZip() {
    const sha = this.latest.sha;
    const res = await fetch(`https://codeload.github.com/${REPO}/zip/${sha}`, { headers: { 'user-agent': 'meet-recorder-updater' }, signal: AbortSignal.timeout(300000) });
    if (!res.ok) throw new Error(`the download answered ${res.status}`);
    const entries = unzip(Buffer.from(await res.arrayBuffer()));
    const files = [];
    for (const [name, data] of Object.entries(entries)) {
      const rel = name.split('/').slice(1).join('/'); // drop the "meet-recorder-bot-<sha>/" folder
      if (!rel || rel.endsWith('/') || KEEP.has(rel.split('/')[0]) || rel.split('/').includes('..')) continue;
      const dst = path.join(ROOT, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst + '.new', data);
      fs.renameSync(dst + '.new', dst);
      if (/\.(command|sh)$/.test(rel)) fs.chmodSync(dst, 0o755);
      files.push(rel);
    }
    if (!files.includes('server.js')) throw new Error('the download was not a complete copy of the app');
    // files the last version had and this one no longer has
    for (const rel of readVersion().files || []) {
      if (!files.includes(rel) && !KEEP.has(rel.split('/')[0])) fs.rmSync(path.join(ROOT, rel), { force: true });
    }
    fs.writeFileSync(VERSION_FILE, JSON.stringify({ sha, updatedAt: new Date().toISOString(), files }, null, 1));
  }

  // check now and every few hours; when there is a new version and isIdle() says nothing is running, update and
  // call onUpdated (which restarts the app)
  auto({ isIdle, onUpdated }) {
    if (process.env.MRB_NO_AUTO_UPDATE) return;
    const tick = async () => {
      await this.check({ quiet: true });
      if (this.status !== 'available' || (await this.locallyChanged())) return; // ('ready': it is downloaded already)
      if (PACKAGED && this.plan().kind !== 'code') return; // a whole new app waits for a click in the panel
      const tryNow = async () => {
        if (!isIdle()) return setTimeout(tryNow, 60000).unref(); // after the meeting or the job
        await this.apply({ later: PACKAGED });
        if (this.status === 'updated' && !PACKAGED) onUpdated(); // (the restart waits for idle again: server.js)
      };
      tryNow();
    };
    setTimeout(tick, 15000).unref();
    setInterval(tick, EVERY).unref();
  }
}

module.exports = { Updater, RESTART_CODE, REPO };
