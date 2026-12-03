// The installed app's code can be updated without a new installer (lib/updater.js): a newer version of the code is
// unpacked into the data folder (<data>/app/<version>), and the installed app hands over to it when it starts.
//
// It hands over only when that code is newer than its own, was made for the same engines (runtime.json's
// fingerprint, packaging/release.js), and has not failed to start twice in a row; otherwise it runs its own code.
// The handed-over code runs with the installed app's engines: its packages (NODE_PATH) and its transcriber.
// Nothing inside the installed app is changed, so macOS keeps trusting it.
const fs = require('fs');
const path = require('path');

const newer = (a, b) => {
  const p = (v) => String(v).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
const readJson = (f) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
};

const updatesDir = (data) => path.join(data, 'app');
const BOOT = (data) => path.join(updatesDir(data), 'boot.json');

// the code to run: { root, version } of a newer update, or null to run the installed code
function pick(bundled, data) {
  const mine = readJson(path.join(bundled, 'runtime.json'));
  const cur = readJson(path.join(updatesDir(data), 'current.json'));
  if (!mine || !cur || !cur.version) return null;
  const root = path.join(updatesDir(data), cur.version);
  const theirs = readJson(path.join(root, 'runtime.json'));
  if (!theirs || theirs.runtime !== mine.runtime || !newer(theirs.version, mine.version)) return null;
  if (!fs.existsSync(path.join(root, 'server.js'))) return null;
  const boot = readJson(BOOT(data)) || {};
  if (boot.version === cur.version && boot.tries >= 2) return null; // it did not start twice: the installed code runs
  return { root, version: cur.version };
}

// Called first thing by the installed server.js. Returns the handed-over server module, or null to go on with its own.
function handOff(bundled) {
  if (process.env.ECHO_PACKAGED !== '1' || process.env.ECHO_APP_ROOT || !process.env.ECHO_DATA) return null;
  const data = path.resolve(process.env.ECHO_DATA);
  const to = pick(bundled, data);
  if (!to) return null;
  const boot = readJson(BOOT(data)) || {};
  fs.writeFileSync(BOOT(data), JSON.stringify({ version: to.version, tries: boot.version === to.version ? (boot.tries || 0) + 1 : 1 }));
  process.env.ECHO_APP_ROOT = to.root;
  process.env.ECHO_BUNDLED_ROOT = bundled;
  // the installed app's packages and transcriber
  const Module = require('module');
  const mods = path.join(bundled, 'node_modules');
  process.env.NODE_PATH = [mods, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  Module._initPaths();
  // Node looks in every node_modules above a file before NODE_PATH: a ~/node_modules (or one above the data
  // folder) would win. The handed-over code's own files look in the installed app's packages only.
  const lookup = Module._nodeModulePaths;
  const real = (p) => {
    try { return fs.realpathSync(p); } catch { return path.resolve(p); }
  };
  const roots = [path.resolve(to.root), real(to.root)];
  Module._nodeModulePaths = (from) => (roots.some((r) => path.resolve(from).startsWith(r)) ? [mods] : lookup(from));
  if (!process.env.WHISPER_CPP) {
    const exe = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
    const find = (dir, depth = 3) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
      for (const e of entries) if (e.isFile() && e.name.toLowerCase() === exe) return path.join(dir, e.name);
      if (depth > 0) for (const e of entries) if (e.isDirectory()) { const f = find(path.join(dir, e.name), depth - 1); if (f) return f; }
      return null;
    };
    const w = find(path.join(bundled, 'bin'));
    if (w) process.env.WHISPER_CPP = w;
  }
  process.env.ECHO_RUN_MAIN = '1';
  return require(path.join(to.root, 'server.js'));
}

// the handed-over code started properly: clear the count of failed starts
function started() {
  if (!process.env.ECHO_APP_ROOT || !process.env.ECHO_DATA) return;
  try { fs.rmSync(BOOT(path.resolve(process.env.ECHO_DATA)), { force: true }); } catch {}
}

module.exports = { handOff, started, pick, newer, updatesDir };
