// A recording's folder is in use while a process writes it: recording.lock names those processes. The rescue of
// cut-off recordings at start (server.js) leaves such a folder alone: another copy of the app (a server left running
// after the window crashed, say) may still be writing it, and taking its files would lose the rest of the meeting.
const fs = require('fs');
const path = require('path');

const LOCK = 'recording.lock';
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // it exists, under another user
  }
};

function lock(dir, pids = [process.pid]) {
  try { fs.writeFileSync(path.join(dir, LOCK), JSON.stringify({ pids: pids.filter((p) => Number.isInteger(p) && p > 0) })); } catch {}
}
function unlock(dir) {
  try { fs.rmSync(path.join(dir, LOCK), { force: true }); } catch {}
}
// another living process (or this one) is writing it
function inUse(dir) {
  try {
    const { pids } = JSON.parse(fs.readFileSync(path.join(dir, LOCK), 'utf8'));
    return (pids || []).some(alive);
  } catch {
    return false;
  }
}

module.exports = { lock, unlock, inUse, LOCK };
