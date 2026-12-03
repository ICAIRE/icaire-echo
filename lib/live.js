// "Transcribe as we go": while a meeting is recorded, its speech is transcribed stretch by stretch in the
// background, so the transcript is ready seconds after it ends instead of minutes.
//
// How (the usual way for Whisper, which works best on whole stretches of speech, not on a stream: the open-source
// local meeting recorders such as Meetily do the same, and word-by-word streaming methods are for live captions):
//  - the audio is read while it is being written: the desktop app's mic.wav and system.wav (from where they have grown
//    to), or the bot's and the browser's audio.part (decoded by ffmpeg as it grows);
//  - every few seconds the new audio is cut into stretches with the SAME rule as the transcript at the end
//    (whisper.speechClips: speech found by the voice detector, split where a new speaker starts, a speaker's pieces
//    joined across short pauses, 25 s at most), and a stretch is transcribed only once nothing can change it any
//    more: a long enough pause after it. So the live transcript is the transcript, not a rougher draft of it;
//  - at the end only the last stretch is left. A recording on this computer has its voices told apart over the
//    whole meeting then (one voice heard for ten seconds is easily taken for another), and the few stretches that
//    turn out to hold two people are transcribed again, split where the second one starts, so each keeps its own
//    language.
// If anything here fails or falls behind, the end of the meeting still transcribes whatever is left, as without it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const ffmpegPath = require('ffmpeg-static');
const whisper = require('./whisper');
const wav = require('./wav');

const SR = 16000;
const TICK_MS = 6000;
// Without speaker turns while recording (on this computer: the voices are told apart at the end), pieces are not
// joined across pauses: one joined stretch would run across speakers and have to be redone. Cut at each pause, the
// live meeting test scored the same (123 of 142 words) as joined (124).
const NO_TURNS_GAP = 0;
// audio before the scan point given to the voice detector again, so it has context at the edge
const LOOK_BACK = 2;
const MIN_CLIP = 1.0;
const r2 = (x) => Math.round(x * 100) / 100;

// ---------- reading a WAV while it is written ----------
// The desktop app writes float32 (or 16-bit) mono WAVs and fixes their header only when they are closed: the data
// is whatever lies after the "data" chunk header, however long the file has become.
function wavLayout(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    if (n < 12 || head.toString('ascii', 0, 4) !== 'RIFF') return null;
    let o = 12;
    let fmt = null;
    while (o + 8 <= n) {
      const id = head.toString('ascii', o, o + 4);
      const size = head.readUInt32LE(o + 4);
      if (id === 'fmt ') {
        let format = head.readUInt16LE(o + 8);
        // WAVE_FORMAT_EXTENSIBLE (what the desktop app's recorder writes for 32-bit float): the real format is the
        // first two bytes of the sub-format GUID, as in lib/wav.js
        if (format === 0xfffe && size >= 26 && o + 8 + 26 <= n) format = head.readUInt16LE(o + 8 + 24);
        fmt = { format, channels: head.readUInt16LE(o + 10), rate: head.readUInt32LE(o + 12), bits: head.readUInt16LE(o + 22) };
      }
      if (id === 'data') return fmt && { ...fmt, data: o + 8 };
      o += 8 + size + (size % 2);
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

// down to 16 kHz, a little at a time, with a box filter as wide as the ratio (no new noise at the joins)
class Downsampler {
  constructor(rate) {
    this.ratio = rate / SR;
    this.pos = 0; // where the next output sample's window starts, in input samples since the start
    this.tail = new Float32Array(0);
    this.base = 0; // input index of tail[0]
  }
  push(input) {
    const all = new Float32Array(this.tail.length + input.length);
    all.set(this.tail);
    all.set(input, this.tail.length);
    const out = [];
    const r = this.ratio;
    while (this.pos + r <= this.base + all.length) {
      const a = Math.floor(this.pos) - this.base;
      const b = Math.max(a + 1, Math.floor(this.pos + r) - this.base);
      let s = 0;
      for (let i = a; i < b; i++) s += all[i];
      out.push(s / (b - a));
      this.pos += r;
    }
    const keep = Math.max(0, Math.floor(this.pos) - this.base);
    this.tail = all.slice(keep);
    this.base += keep;
    return Float32Array.from(out);
  }
}

class WavFollower {
  constructor(file) {
    this.file = file;
    this.layout = null;
    this.offset = 0;
    this.down = null;
  }
  // the new 16 kHz samples since the last call
  read() {
    if (!fs.existsSync(this.file)) return new Float32Array(0);
    if (!this.layout) {
      this.layout = wavLayout(this.file);
      if (!this.layout) return new Float32Array(0);
      this.offset = this.layout.data;
      this.down = new Downsampler(this.layout.rate);
    }
    const { bits, format, channels } = this.layout;
    const frame = (bits / 8) * channels;
    const size = fs.statSync(this.file).size;
    const n = Math.floor((size - this.offset) / frame);
    if (n <= 0) return new Float32Array(0);
    const buf = Buffer.alloc(n * frame);
    const fd = fs.openSync(this.file, 'r');
    try {
      fs.readSync(fd, buf, 0, buf.length, this.offset);
    } finally {
      fs.closeSync(fd);
    }
    this.offset += buf.length;
    const mono = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let c = 0; c < channels; c++) {
        const at = i * frame + c * (bits / 8);
        s += format === 3 ? buf.readFloatLE(at) : bits === 16 ? buf.readInt16LE(at) / 32768 : 0;
      }
      mono[i] = s / channels;
    }
    return this.down.push(mono);
  }
}

// ---------- the live transcript ----------
class LiveTranscript extends EventEmitter {
  // sources: { wavs: [file, ...] } (summed, like the mix at the end) or { stream: file } (webm/ogg as it grows)
  // turns(): the speaker turns known so far, [[start, end, who]] in seconds (the bot's), or null
  constructor({ dir, sources, engine, model, language = null, turns = null, tickMs = TICK_MS }) {
    super();
    Object.assign(this, { dir, sources, engine, model, language, turns, tickMs });
    this.work = fs.mkdtempSync(path.join(os.tmpdir(), 'echo-live-'));
    this.chunks = []; // 16 kHz audio not yet thrown away, from sample index this.base
    this.base = 0;
    this.length = 0;
    this.scan = 0; // seconds: everything before this is transcribed
    this.parts = []; // [{ clip, language, segments }]
    this.busy = null;
    this.failed = null;
    this.stopped = false;
    this.n = 0;
  }

  get seconds() {
    return (this.base + this.length) / SR;
  }

  start() {
    if (this.sources.wavs) {
      this.followers = this.sources.wavs.map((f) => new WavFollower(f));
      this.pending = this.followers.map(() => []);
    } else if (this.sources.stream) this.startStream(this.sources.stream);
    this.timer = setInterval(() => this.tick().catch((e) => this.fail(e)), this.tickMs);
    if (this.timer.unref) this.timer.unref();
    return this;
  }

  startStream(file) {
    // -follow 1: keep reading as the file grows, until this process is stopped
    const waitFor = () => {
      if (this.stopped) return;
      if (!fs.existsSync(file) || fs.statSync(file).size < 1024) return void setTimeout(waitFor, 1000);
      this.ff = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-follow', '1', '-i', file, '-vn', '-ac', '1', '-ar', String(SR), '-f', 'f32le', 'pipe:1'], { windowsHide: true });
      let rest = Buffer.alloc(0);
      this.ff.stdout.on('data', (d) => {
        const b = rest.length ? Buffer.concat([rest, d]) : d;
        const n = Math.floor(b.length / 4);
        const f = new Float32Array(n);
        for (let i = 0; i < n; i++) f[i] = b.readFloatLE(i * 4);
        rest = b.subarray(n * 4);
        this.append(f);
      });
      this.ff.on('error', (e) => this.fail(e));
    };
    waitFor();
  }

  append(f) {
    if (!f.length) return;
    this.chunks.push(f);
    this.length += f.length;
  }

  // the desktop app's files: each source's new audio, summed sample by sample as far as all of them have reached
  // (ffmpeg's mix at the end lines them up the same way: each from its own start)
  pull() {
    if (!this.followers) return;
    this.followers.forEach((fo, i) => {
      const f = fo.read();
      if (f.length) this.pending[i].push(f);
    });
    const live = this.followers.map((fo, i) => (fo.layout ? i : -1)).filter((i) => i >= 0);
    if (!live.length) return;
    const have = live.map((i) => this.pending[i].reduce((a, f) => a + f.length, 0));
    const n = Math.min(...have);
    if (n <= 0) return;
    const mix = new Float32Array(n);
    for (const i of live) {
      let at = 0;
      while (at < n) {
        const f = this.pending[i][0];
        const take = Math.min(f.length, n - at);
        for (let k = 0; k < take; k++) mix[at + k] += f[k];
        at += take;
        if (take === f.length) this.pending[i].shift();
        else this.pending[i][0] = f.subarray(take);
      }
    }
    for (let k = 0; k < n; k++) mix[k] = Math.max(-1, Math.min(1, mix[k]));
    this.append(mix);
  }

  // samples from second a to second b (only what has not been thrown away)
  slice(a, b) {
    const from = Math.max(this.base, Math.round(a * SR));
    const to = Math.min(this.base + this.length, Math.round(b * SR));
    const out = new Float32Array(Math.max(0, to - from));
    let at = this.base;
    let w = 0;
    for (const f of this.chunks) {
      const s = Math.max(from, at);
      const e = Math.min(to, at + f.length);
      if (e > s) {
        out.set(f.subarray(s - at, e - at), w);
        w += e - s;
      }
      at += f.length;
      if (at >= to) break;
    }
    return out;
  }

  // throw away audio well before the scan point
  compact() {
    const keep = Math.round(Math.max(0, this.scan - LOOK_BACK - 1) * SR);
    while (this.chunks.length && this.base + this.chunks[0].length <= keep) {
      this.base += this.chunks[0].length;
      this.length -= this.chunks[0].length;
      this.chunks.shift();
    }
  }

  // a failure ends the live transcript: no more ticks or ffmpeg; the end of the meeting transcribes it all instead
  fail(e) {
    if (!this.failed) this.failed = e && e.message ? e.message : String(e);
    this.stop();
  }

  // one look at the new audio: cut it, and transcribe the stretches that cannot change any more (all of them when final)
  tick(final = false) {
    if (this.busy) return final ? this.busy.then(() => this.tick(true)) : this.busy;
    this.busy = (async () => {
      this.pull();
      const end = this.seconds;
      if (!final && end - this.scan < 3.5) return;
      const from = Math.max(0, this.scan - LOOK_BACK);
      const audio = this.slice(from, end);
      const turns = this.turns ? (this.turns() || []).map(([s, e, who, lag]) => [s - from, e - from, who, lag]).filter((t) => t[1] > 0) : [];
      const gap = this.turns ? whisper.JOIN_GAP : NO_TURNS_GAP;
      // a stretch that ended this long before the newest audio cannot be joined to anything any more
      const settle = gap + 1.0;
      const clips = (await whisper.speechClips(audio, turns, SR, { joinGap: gap }))
        .map(([a, b]) => [r2(Math.max(a + from, this.scan)), r2(b + from)])
        .filter(([a, b]) => b - a >= 0.5);
      const ready = final ? clips : clips.filter(([, b]) => b <= end - settle);
      if (!ready.length) {
        if (final) this.scan = end;
        return;
      }
      await this.transcribe(ready);
      this.scan = final ? end : ready[ready.length - 1][1];
      this.compact();
      this.emit('update');
    })().finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  // whisper-cli over clip files, one model load for all of them
  async transcribe(clips, source = null) {
    const names = clips.map(([a, b]) => {
      const name = `l${String(this.n++).padStart(5, '0')}.wav`;
      const samples = source ? source.subarray(Math.round(a * SR), Math.round(b * SR)) : this.slice(a, b);
      wav.write16(path.join(this.work, name), samples, SR);
      return name;
    });
    const args = whisper.whisperArgs(this.model, this.language);
    for (const n of names) args.push('-f', n);
    const code = await new Promise((resolve) => {
      const c = spawn(this.engine, args, { cwd: this.work, windowsHide: true });
      this.child = c;
      c.stdout.on('data', () => {});
      c.stderr.on('data', () => {});
      c.on('error', () => resolve(-1));
      c.on('close', resolve);
    });
    this.child = null;
    if (code !== 0) throw new Error(`the transcriber stopped (code ${code})`);
    const out = [];
    names.forEach((n, k) => {
      const f = path.join(this.work, n + '.json');
      if (fs.existsSync(f)) out.push({ clip: clips[k], ...whisper.readClip(f, clips[k]) });
      for (const x of [n, n + '.json']) fs.rmSync(path.join(this.work, x), { force: true });
    });
    this.parts.push(...out);
    this.parts.sort((x, y) => x.clip[0] - y.clip[0]);
    return out;
  }

  // the lines so far, for the live view
  recent(limit = 40) {
    const segs = this.parts.flatMap((p) => p.segments.map((s) => ({ start: s.start, end: s.end, text: s.text })));
    return segs.slice(-limit);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    // ffmpeg -follow waiting at the end of the file ignores SIGTERM on macOS; what it would still send is not needed
    try { this.ff && this.ff.exitCode === null && this.ff.kill('SIGKILL'); } catch {}
  }

  // At the end, with the finished audio.wav (16 kHz, the same audio): transcribe what is left, from where the live
  // transcript reached. turns: the meeting's speaker turns now that they are known.
  async finish(samples, turns = []) {
    this.stop();
    if (this.busy) await this.busy.catch(() => {});
    if (this.failed) throw new Error(this.failed);
    // the rest comes from the finished file, not from the copy read while it was written
    const from = Math.max(0, this.scan - LOOK_BACK);
    const tail = samples.subarray(Math.round(from * SR));
    const shifted = turns.map(([s, e, who, lag]) => [s - from, e - from, who, lag]).filter((t) => t[1] > 0);
    const clips = (await whisper.speechClips(tail, shifted)).map(([a, b]) => [r2(Math.max(a + from, this.scan)), r2(b + from)]).filter(([a, b]) => b - a >= 0.5);
    if (clips.length) await this.transcribe(clips, samples);
    this.scan = samples.length / SR;
  }

  // Once the voices are told apart (a recording on this computer): a stretch transcribed live that holds a new
  // speaker's start is transcribed again, cut there, so each person keeps their own language.
  async respeak(samples, turns) {
    const starts = [];
    let prev = null;
    for (const [s, , who, lag = whisper.INDICATOR_LAG] of turns) {
      if (who !== prev) starts.push(Math.max(0, s - lag));
      prev = who;
    }
    const mixed = this.parts.filter((p) => starts.some((x) => x > p.clip[0] + MIN_CLIP && x < p.clip[1] - MIN_CLIP));
    if (!mixed.length) return 0;
    const cuts = [];
    for (const p of mixed) {
      let a = p.clip[0];
      for (const x of starts.filter((x) => x > p.clip[0] + MIN_CLIP && x < p.clip[1] - MIN_CLIP)) {
        cuts.push([r2(a), r2(x)]);
        a = x;
      }
      cuts.push([r2(a), p.clip[1]]);
    }
    this.parts = this.parts.filter((p) => !mixed.includes(p));
    await this.transcribe(cuts, samples);
    return mixed.length;
  }

  // whisper.json, as the transcriber at the end writes it
  write(out, { device, duration }) {
    const spoken = {};
    for (const p of this.parts) if (p.language && p.segments.length) spoken[p.language] = (spoken[p.language] || 0) + (p.clip[1] - p.clip[0]);
    const language = this.language || Object.entries(spoken).sort((a, b) => b[1] - a[1]).map((x) => x[0])[0] || null;
    const segments = this.parts.flatMap((p) => p.segments);
    fs.writeFileSync(out + '.tmp', JSON.stringify({ model: this.model.name, device, language, duration, segments, live: true }, null, 1));
    fs.renameSync(out + '.tmp', out);
  }

  // never throws: on Windows the folder can still be held by a transcriber that is being stopped (it is a temp
  // folder; the system clears it)
  dispose() {
    this.stop();
    try { this.child && this.child.kill(); } catch {}
    try { fs.rmSync(this.work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
}

// The transcription job at the end of a meeting that was transcribed as it went: the same steps and progress as
// whisper.TranscribeJob (the panel shows it the same way), with most of the work already done.
class LiveFinishJob extends whisper.TranscribeJob {
  constructor({ live, ...opts }) {
    super(opts);
    this.live = live;
  }
  async run() {
    const live = this.live;
    try {
      const { samples, rate } = wav.read(this.audio);
      if (rate !== SR) throw new Error(`expected 16 kHz audio, got ${rate} Hz`);
      this.set({ duration: r2(samples.length / SR) });
      const speakersFile = path.join(path.dirname(this.audio), 'speakers.json');
      if (this.separate) {
        this.set({ status: 'separating' });
        try {
          const diarize = require('./diarize');
          await diarize.ensureModels();
          if (this.status === 'cancelled') return this;
          await diarize.writeSpeakers(path.dirname(this.audio), samples, { numSpeakers: this.people || -1 });
        } catch (e) {
          this.note = 'The voices could not be told apart (' + e.message + '). The transcript has no speaker names.';
        }
        if (this.status === 'cancelled') return this;
      }
      const turns = whisper.loadTurns(speakersFile);
      this.set({ status: 'running', runStartedAt: Date.now(), at: Math.min(live.scan, this.duration) });
      await live.finish(samples, turns);
      if (this.status === 'cancelled') return this;
      if (this.separate && turns.length) await live.respeak(samples, turns);
      if (this.status === 'cancelled') return this;
      live.write(this.out, { device: this.device, duration: this.duration });
      this.set({ status: 'merging', at: this.duration });
    } catch (e) {
      if (this.status !== 'cancelled') {
        // what was transcribed live is not trusted: the whole recording is transcribed, as without the option
        // (the voices are already told apart into speakers.json, so that is not done twice)
        live.dispose();
        console.log('live transcript failed at the end (' + e.message + '); transcribing the whole recording');
        this.separate = this.separate && !fs.existsSync(path.join(path.dirname(this.audio), 'speakers.json'));
        this.set({ status: 'loading', error: null });
        return super.run();
      }
    } finally {
      live.dispose();
    }
    return this;
  }
  cancel() {
    if (!this.active) return;
    this.set({ status: 'cancelled' });
    try { this.live.child && this.live.child.kill(); } catch {}
  }
}

module.exports = { LiveTranscript, LiveFinishJob, WavFollower, Downsampler, wavLayout };
