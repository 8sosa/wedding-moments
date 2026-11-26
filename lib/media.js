'use strict';
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const FFMPEG = require('ffmpeg-static') || 'ffmpeg';
const { abs } = require('./storage');

const run = (args) => new Promise((resolve, reject) =>
  execFile(FFMPEG, args, { maxBuffer: 1 << 26 }, (e, out, err) => e ? reject(new Error((err || e.message).slice(-500))) : resolve(err)));

// ffmpeg prints "Duration: HH:MM:SS.xx" for any input, local file or http URL (range requests).
async function probe(src) {
  const err = await new Promise(res => execFile(FFMPEG, ['-hide_banner', '-i', src], { maxBuffer: 1 << 24 }, (_e, _o, stderr) => res(stderr || '')));
  const hasVideo = /Stream #\d+:\d+.*Video:/.test(err);
  const m = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  let duration = m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 0;
  if (!m && hasVideo) { // duration unknown in the header: decode to measure
    const e2 = await new Promise(res => execFile(FFMPEG, ['-v', 'error', '-stats', '-i', src, '-f', 'null', '-'], { maxBuffer: 1 << 24 }, (_e, _o, s) => res(s || '')));
    const t = [...e2.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].pop();
    if (t) duration = (+t[1]) * 3600 + (+t[2]) * 60 + parseFloat(t[3]);
  }
  return { hasVideo, hasAudio: /Stream #\d+:\d+.*Audio:/.test(err), duration };
}

async function frameJpeg(src, atSeconds) {
  const out = path.join(os.tmpdir(), `frame-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
  try {
    await run(['-y', '-v', 'error', '-ss', String(atSeconds), '-i', src, '-frames:v', '1', '-vf', 'scale=640:-2', out]);
    return fs.readFileSync(out);
  } finally { fs.promises.unlink(out).catch(() => {}); }
}
module.exports = { FFMPEG, run, probe, frameJpeg, abs };
