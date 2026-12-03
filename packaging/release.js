// What makes an in-app update possible (lib/updater.js).
//
// An installed ICAIRE Echo is two layers:
//  - the ENGINES: Node, the installed packages (node_modules), the transcriber (bin/), the desktop shell: about 330 MB,
//    and they rarely change;
//  - the APP CODE: the repository's own files (server, lib/, ui/, voice/): a few MB, and they change in most releases.
// The engines fingerprint below identifies the engine layer. When a new release has the same fingerprint as the
// installed app, the app downloads only the new code (the "-app.zip" made here); otherwise it downloads the full
// installer for its platform and puts it in place itself.
//
//   node packaging/release.js id                 the engines fingerprint
//   node packaging/release.js stage <app dir>    writes <app dir>/runtime.json (the builds call this)
//   node packaging/release.js publish <dir>      writes <dir>/ICAIRE-Echo-<v>-app.zip and <dir>/echo-update.json,
//                                                with the size and sha256 of the installers already in <dir>
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const VERSION = require('../package.json').version;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

// the files of the app code: what git tracks, as the builds stage them (packaging/mac/build.sh, windows/build.ps1)
const appFiles = () =>
  execFileSync('git', ['-C', REPO, 'ls-files'], { encoding: 'utf8' })
    .split('\n')
    .filter((f) => f && !/^(test|packaging|desktop|docs|\.github)\//.test(f) && !/^(TODO|PRODUCT|DESIGN)\.md$/.test(f));

// ---------- the engines fingerprint ----------
// Everything that decides the engine layer, with the app's own version number taken out (it changes every release).
function runtimeId() {
  const h = crypto.createHash('sha256');
  const add = (name, text) => h.update(name + '\0' + text + '\0');
  const lock = JSON.parse(fs.readFileSync(path.join(REPO, 'package-lock.json'), 'utf8'));
  delete lock.version;
  if (lock.packages && lock.packages['']) delete lock.packages[''].version;
  add('package-lock.json', JSON.stringify(lock));
  // the transcriber the Windows build downloads is named in lib/whisper.js (read as text: no packages needed here)
  const w = /const WINDOWS_BUILDS = \{[\s\S]*?\n\};/.exec(fs.readFileSync(path.join(REPO, 'lib/whisper.js'), 'utf8'));
  if (!w) throw new Error('WINDOWS_BUILDS not found in lib/whisper.js');
  add('whisper-windows', w[0].replace(/\r/g, ''));
  // the shell's files as git has them (not what a build left in desktop/)
  const tracked = execFileSync('git', ['-C', REPO, 'ls-files', 'desktop'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const files = [...tracked, 'packaging/mac/build.sh', 'packaging/windows/build.ps1'].map((f) => path.join(REPO, f)).sort();
  for (const f of files) {
    const rel = path.relative(REPO, f).split(path.sep).join('/');
    // the same on every computer: Windows checks text files out with CRLF line ends
    let text = Buffer.from(fs.readFileSync(f).filter((b) => b !== 13));
    if (rel === 'desktop/Cargo.toml') text = String(text).replace(/^version\s*=.*$/m, '');
    else if (rel === 'desktop/Cargo.lock') text = String(text).replace(/(name = "icaire-echo"\nversion = )"[^"]*"/, '$1""');
    else if (rel === 'desktop/tauri.conf.json') {
      const j = JSON.parse(text);
      delete j.version;
      text = JSON.stringify(j);
    }
    add(rel, text);
  }
  return h.digest('hex').slice(0, 16);
}

// ---------- a zip, written by hand (no packages here) ----------
function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6); // names in UTF-8
    head.writeUInt16LE(8, 8); // deflate
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    locals.push(head, nameBuf, packed);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(packed.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'id') console.log(runtimeId());
  else if (cmd === 'stage') {
    fs.writeFileSync(path.join(arg, 'runtime.json'), JSON.stringify({ version: VERSION, runtime: runtimeId() }, null, 2));
    console.log(`runtime.json: ${VERSION}, engines ${runtimeId()}`);
  } else if (cmd === 'publish') {
    const out = path.resolve(arg);
    const runtime = runtimeId();
    const entries = appFiles().map((f) => [f, fs.readFileSync(path.join(REPO, f))]);
    entries.push(['runtime.json', Buffer.from(JSON.stringify({ version: VERSION, runtime }, null, 2))]);
    const appZip = zip(entries);
    const appName = `ICAIRE-Echo-${VERSION}-app.zip`;
    fs.writeFileSync(path.join(out, appName), appZip);
    const asset = (name) => {
      const f = path.join(out, name);
      if (!fs.existsSync(f)) return null;
      const b = fs.readFileSync(f);
      return { name, size: b.length, sha256: sha256(b) };
    };
    const manifest = {
      version: VERSION,
      runtime,
      app: asset(appName),
      mac: asset(`ICAIRE-Echo-${VERSION}-mac.dmg`),
      windows: asset(`ICAIRE-Echo-${VERSION}-windows-setup.exe`),
    };
    fs.writeFileSync(path.join(out, 'echo-update.json'), JSON.stringify(manifest, null, 2));
    console.log(`echo-update.json: ${VERSION}, engines ${runtime}, app code ${(appZip.length / 1e6).toFixed(1)} MB (${entries.length} files)`);
  } else {
    console.error('usage: node packaging/release.js id | stage <app dir> | publish <dir>');
    process.exit(1);
  }
}

module.exports = { runtimeId, zip };
