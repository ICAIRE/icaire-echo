// Launches the bot's Chrome, wires the in-page recorder to files on disk, and finalizes output.
const fs = require('fs');
const path = require('path');
// playwright-core is loaded only when the bot or the sign-in window opens: loading it costs 170 ms and 90 MB
const chromium = () => require('playwright-core').chromium;

// Google Chrome on Windows, macOS or Linux. Set CHROME_PATH to use another copy.
function findChrome() {
  const env = process.env;
  const list = [env.CHROME_PATH];
  if (process.platform === 'win32') {
    for (const base of [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA, 'C:\\Program Files', 'C:\\Program Files (x86)']) {
      if (base) list.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    const app = 'Google Chrome.app/Contents/MacOS/Google Chrome';
    list.push(path.join('/Applications', app), path.join(require('os').homedir(), 'Applications', app));
  } else {
    list.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  return list.find((p) => p && fs.existsSync(p)) || list.filter(Boolean)[0] || 'chrome';
}
const CHROME = findChrome();
const HAS_CHROME = fs.existsSync(CHROME);
const ROOT = path.join(__dirname, '..');
const PROFILE = path.join(require('./paths').DATA, 'bot-profile');

// The profile inside PROFILE that holds the bot's Google sign-in. Signing a work (Google Workspace) account in to
// Chrome puts it in a profile of its own ("Profile 1"), so the first profile ("Default") stays signed out: the bot,
// the sign-in window and the "signed in?" check all use the profile Chrome last used that has an account.
function profileDir(root = PROFILE) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(root, 'Local State'), 'utf8')).profile || {};
    const dirs = [st.last_used, ...Object.keys(st.info_cache || {}), 'Default'].filter((d, i, a) => d && /^[\w ]+$/.test(d) && a.indexOf(d) === i);
    const hasAccount = (d) => {
      try { return (JSON.parse(fs.readFileSync(path.join(root, d, 'Preferences'), 'utf8')).account_info || []).some((a) => a && a.email); } catch { return false; }
    };
    return dirs.find(hasAccount) || st.last_used || 'Default';
  } catch {
    return 'Default';
  }
}

function chromeArgs({ show, talk = false }) {
  const args = [
    '--auto-accept-this-tab-capture', // lets the bot record its own tab with no picker
    '--autoplay-policy=no-user-gesture-required',
    '--disable-blink-features=AutomationControlled',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--lang=en-US',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1600,900',
  ];
  // Unless you talk through the bot's window yourself: no mic or camera, and no sound out (you would hear it twice)
  // and Chrome's stand-in devices: it then never touches the real camera or microphone, not even to list them when
  // headphones come and go. (Started by ICAIRE Echo, Chrome's camera access counts as the app's; macOS stopped it
  // for that on 2026-12-01.) The bot records Meet's own tab, which is not a device.
  if (!talk) args.push('--deny-permission-prompts', '--mute-audio', '--use-fake-device-for-media-stream');
  // Hidden mode runs Chrome headless; make it introduce itself as regular Chrome.
  if (!show) args.push('--user-agent=' + regularUserAgent());
  return args;
}

function regularUserAgent() {
  let major = '157';
  try {
    const dir = path.dirname(CHROME);
    const v = fs.readdirSync(dir).find((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d));
    if (v) major = v.split('.')[0];
  } catch {}
  if (process.platform === 'darwin') {
    try {
      const plist = fs.readFileSync(path.join(path.dirname(CHROME), '..', 'Info.plist'), 'utf8');
      const v = /CFBundleShortVersionString<\/key>\s*<string>(\d+)/.exec(plist);
      if (v) major = v[1];
    } catch {}
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

// The meeting's files. A file that cannot be written (disk full, the folder removed) is reported once and the rest
// of the meeting goes on; a write stream with no 'error' listener would end the whole app mid-meeting.
function openRecordingFiles(outDir, onNotice = () => {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const told = new Set();
  const watch = (name, stream) => {
    stream.on('error', (e) => {
      if (told.has(name)) return;
      told.add(name);
      console.log(`${name} could not be written: ${e.message}`);
      onNotice(`The recording could not be written to this computer (${e.code || e.message}). Check there is space, then stop and start again.`);
    });
    return stream;
  };
  const files = {};
  for (const [kind, name] of [['video', 'video.part'], ['audio', 'audio.part']]) files[kind] = { name, stream: watch(name, fs.createWriteStream(path.join(outDir, name))) };
  const events = watch('events.ndjson', fs.createWriteStream(path.join(outDir, 'events.ndjson')));
  const close = () => {
    for (const s of [files.video.stream, files.audio.stream, events]) try { s.end(); } catch {}
  };
  return { files, events, close };
}

// testMedia (tests only): Chrome's fake camera and microphone, and talk mode may stay hidden
async function launch({ outDir, show = false, talk = false, testMedia = false, profile = PROFILE, onNotice = () => {} }) {
  if (talk && !testMedia) show = true;
  const headless = !show;
  const { files, events, close: closeFiles } = openRecordingFiles(outDir, onNotice);
  const state = { names: {}, nameHistory: [], eventCount: 0, events: [], bytes: { video: 0, audio: 0 } };
  // the names and the start, on disk as they change: a meeting cut off by a crash is rescued with them (server.js)
  const saveNames = () => {
    try { fs.writeFileSync(path.join(outDir, 'names.json'), JSON.stringify({ names: state.names, nameHistory: state.nameHistory, info: state.info || null })); } catch {}
  };

  let context;
  try {
    context = await chromium().launchPersistentContext(profile, {
      executablePath: CHROME,
      headless,
      viewport: headless ? { width: 1600, height: 900 } : null,
      locale: 'en-US',
      args: [`--profile-directory=${profileDir(profile)}`, ...chromeArgs({ show, talk }), ...(testMedia ? ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] : [])],
      // the Mac keychain and Chrome's normal password store, as in the sign-in window: otherwise the bot cannot read
      // the Google sign-in and Google turns it away as an anonymous guest
      ignoreDefaultArgs: ['--enable-automation', '--use-mock-keychain', '--password-store=basic'],
    });
  } catch (e) {
    closeFiles(); // the browser did not start: nothing will be written
    throw e;
  }

  if (talk) await context.grantPermissions(['microphone', 'camera'], { origin: 'https://meet.google.com' });
  await context.exposeFunction('__mrbWrite', (kind, b64) =>
    new Promise((res) => {
      const buf = Buffer.from(b64, 'base64');
      state.bytes[kind] += buf.length;
      files[kind].stream.write(buf, res);
    })
  );
  await context.exposeFunction('__mrbEvents', (json) => {
    const batch = JSON.parse(json);
    state.eventCount += batch.length;
    for (const e of batch) state.events.push(e);
    events.write(batch.map((e) => JSON.stringify(e)).join('\n') + '\n');
  });
  await context.exposeFunction('__mrbNames', (json, t) => {
    const map = JSON.parse(json);
    for (const [pid, names] of Object.entries(map)) {
      if (JSON.stringify(state.names[pid]) !== JSON.stringify(names)) state.nameHistory.push({ t, pid, names });
      state.names[pid] = names;
    }
    saveNames();
  });
  await context.exposeFunction('__mrbNotice', (what) => onNotice(what));
  await context.addInitScript({ path: path.join(ROOT, 'page', 'agent.js') });

  const page = context.pages()[0] || (await context.newPage());

  async function start() {
    const info = await page.evaluate((withMic) => window.__mrb.start({ withMic }), talk);
    state.info = info;
    saveNames();
    return info;
  }

  async function stop() {
    let result = { durationMs: 0 };
    try {
      // the page may have stopped answering: what was already written is kept
      result = (await Promise.race([page.evaluate(() => window.__mrb.stop()), new Promise((_, j) => setTimeout(() => j(new Error('no answer')), 15000))])) || result;
    } catch (e) {
      console.warn('  (page was gone before stop; keeping what was already written)');
    }
    await Promise.all(
      [...Object.values(files).map((f) => f.stream), events].map((s) => new Promise((r) => s.end(r)))
    );
    state.durationMs = result.durationMs;
    return result;
  }

  return { context, page, start, stop, state, outDir, closeFiles };
}

// Is a Chrome open on the bot's profile (the sign-in window, or the bot)? Chrome holds a lock in the profile folder
// while it runs: SingletonLock on a Mac or Linux, a locked "lockfile" on Windows.
function profileInUse(root = PROFILE) {
  if (process.platform === 'win32') {
    const lock = path.join(root, 'lockfile');
    if (!fs.existsSync(lock)) return false;
    try {
      fs.closeSync(fs.openSync(lock, 'r+'));
      return false;
    } catch {
      return true;
    }
  }
  // the lock names "<computer>-<process id>"; Chrome may leave it behind when it is stopped, and then it is stale
  let target;
  try {
    target = fs.readlinkSync(path.join(root, 'SingletonLock'));
  } catch {
    return false;
  }
  const pid = Number(String(target).split('-').pop());
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // alive, someone else's
  }
}

// The Google accounts signed in to the bot's browser, as Google lists them (the first is the one Meet uses), read
// in the bot's own Chrome, hidden. Only when nothing else has the profile open.
async function googleAccounts(root = PROFILE) {
  const { listGoogleAccounts } = require('./meet');
  const ctx = await chromium().launchPersistentContext(root, {
    executablePath: CHROME,
    headless: true,
    args: [`--profile-directory=${profileDir(root)}`],
    ignoreDefaultArgs: ['--enable-automation', '--use-mock-keychain', '--password-store=basic'],
  });
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    return await listGoogleAccounts(page);
  } finally {
    await ctx.close().catch(() => {});
  }
}

module.exports = { launch, PROFILE, CHROME, HAS_CHROME, regularUserAgent, profileDir, profileInUse, googleAccounts, openRecordingFiles };
