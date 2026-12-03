// The live transcript's life cycle (lib/live.js): stopping it ends its ffmpeg, a failure stops it, cleaning up never
// throws, and a live transcript that failed at the end gives way to the full transcription.
// Run: node --test test/live.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ffmpeg = require('ffmpeg-static');
const { LiveTranscript, LiveFinishJob } = require('../lib/live');
const whisper = require('../lib/whisper');

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const model = { name: 'test', path: '/nonexistent' };

test('stopping a live transcript ends the ffmpeg that follows the growing file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-live-ff-'));
  const src = path.join(dir, 'audio.part');
  spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=3', '-c:a', 'libopus', '-f', 'webm', src]);
  const live = new LiveTranscript({ dir, sources: { stream: src }, engine: '/usr/bin/false', model, tickMs: 60000 }).start();
  for (let i = 0; i < 50 && !live.ff; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(live.ff && live.ff.pid, 'ffmpeg started');
  const pid = live.ff.pid;
  await new Promise((r) => setTimeout(r, 1500)); // at the end of the file, waiting for more (-follow 1)
  live.dispose();
  for (let i = 0; i < 30 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  const left = alive(pid);
  if (left) process.kill(pid, 'SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(left, false, 'ffmpeg is gone 3 s after dispose');
});

test('a failure stops the live transcript, and cleaning up never throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-live-fail-'));
  const live = new LiveTranscript({ dir, sources: { wavs: [path.join(dir, 'mic.wav')] }, engine: '/usr/bin/false', model, tickMs: 60000 }).start();
  live.fail(new Error('the transcriber stopped (code 1)'));
  assert.equal(live.stopped, true, 'no more ticks after a failure');
  const rm = fs.rmSync;
  fs.rmSync = () => { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); }; // Windows, a file still open
  try {
    assert.doesNotThrow(() => live.dispose());
  } finally {
    fs.rmSync = rm;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('when the live transcript fails at the end, the whole recording is transcribed instead', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrb-live-fallback-'));
  const audio = path.join(dir, 'audio.wav');
  require('../lib/wav').write16(audio, new Float32Array(16000), 16000);
  const live = new LiveTranscript({ dir, sources: { wavs: [path.join(dir, 'mic.wav')] }, engine: '/usr/bin/false', model, tickMs: 60000 }).start();
  live.finish = async () => { throw new Error('the transcriber stopped (code 1)'); };
  const full = whisper.TranscribeJob.prototype.run;
  let ranFull = false;
  whisper.TranscribeJob.prototype.run = async function () {
    ranFull = true;
    this.set({ status: 'merging' });
    return this;
  };
  try {
    const job = new LiveFinishJob({ id: 'x', audio, out: path.join(dir, 'whisper.json'), engine: '/usr/bin/false', device: 'cpu', model, live });
    await job.run();
    assert.equal(ranFull, true, 'the full transcription ran');
    assert.equal(job.status, 'merging');
  } finally {
    whisper.TranscribeJob.prototype.run = full;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
