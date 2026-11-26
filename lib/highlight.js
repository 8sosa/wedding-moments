'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const FFMPEG = require('ffmpeg-static') || 'ffmpeg';
const { titleCard } = require('./cards');

const run = (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd === 'ffmpeg' ? FFMPEG : cmd, args, { maxBuffer: 1 << 26 }, (e, out, err) => e ? reject(new Error((err || e.message).slice(-400))) : resolve(out)));
const pickEven = (arr, n) => arr.length <= n ? arr : Array.from({ length: n }, (_, i) => arr[Math.floor(i * arr.length / n)]);

const W = +process.env.HIGHLIGHT_WIDTH || 720, H = Math.round(W * 16 / 9 / 2) * 2; // vertical 9:16 for Reels / TikTok / Status
// Blurred, filled background with the original centred on top: nothing gets cropped.
const VF = `split[a][b];[a]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=40:6[bg];` +
  `[b]scale=${W}:${H}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,fps=30,format=yuv420p`;
const ENC = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '128k', '-movflags', '+faststart'];

async function hasAudio(file) {
  try { return (await require('./media').probe(file)).hasAudio; } catch { return false; }
}

async function stillSegment(img, out, secs) {
  await run('ffmpeg', ['-y', '-v', 'error', '-loop', '1', '-t', String(secs), '-i', img,
    '-f', 'lavfi', '-t', String(secs), '-i', 'anullsrc=r=44100:cl=stereo',
    '-vf', VF, '-shortest', ...ENC, out]);
}

async function clipSegment(file, out, secs) {
  const audio = await hasAudio(file);
  const args = ['-y', '-v', 'error', '-t', String(secs), '-i', file];
  if (!audio) args.push('-f', 'lavfi', '-t', String(secs), '-i', 'anullsrc=r=44100:cl=stereo');
  args.push('-vf', VF, '-map', '0:v:0', '-map', audio ? '0:a:0' : '1:a:0', '-shortest', ...ENC, out);
  await run('ffmpeg', args);
}

async function buildHighlight({ items, clipSeconds, maxItems, title, subtitle, out, work }) {
  fs.mkdirSync(work, { recursive: true });
  try {
    const chosen = pickEven(items, maxItems);
    const segs = [];
    const add = f => segs.push(f);

    const intro = path.join(work, 'intro.jpg');
    await titleCard({ width: W, height: H, title, subtitle, kicker: 'Our wedding', out: intro });
    await stillSegment(intro, path.join(work, 's000.mp4'), 3); add('s000.mp4');

    for (let i = 0; i < chosen.length; i++) {
      const it = chosen[i], name = `s${String(i + 1).padStart(3, '0')}.mp4`, o = path.join(work, name);
      if (it.type === 'photo') await stillSegment(it.path, o, 3);
      else await clipSegment(it.path, o, Math.min(it.duration || clipSeconds, clipSeconds));
      add(name);
    }

    const outro = path.join(work, 'outro.jpg');
    await titleCard({ width: W, height: H, title: 'Thank you', subtitle: `${title} · memories shared by our guests`, out: outro });
    await stillSegment(outro, path.join(work, 'send.mp4'), 3); add('send.mp4');

    fs.writeFileSync(path.join(work, 'list.txt'), segs.map(f => `file '${f}'`).join('\n'));
    const tmpOut = out + '.part.mp4';
    await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(work, 'list.txt'), '-c', 'copy', '-movflags', '+faststart', tmpOut]);
    fs.renameSync(tmpOut, out);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
module.exports = { buildHighlight };
