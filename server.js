'use strict';
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const Database = require('better-sqlite3');
const archiver = require('archiver');
const QRCode = require('qrcode');
const { customAlphabet } = require('nanoid');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { buildCollage } = require('./lib/collage');
const { buildHighlight } = require('./lib/highlight');

const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const MAX_VIDEO_SECONDS = 30; // hard cap per guest video
const MAX_FILE_MB = 250;
const UP = path.join(DATA, 'uploads');
const TMP = path.join(DATA, 'tmp');
fs.mkdirSync(UP, { recursive: true });
fs.mkdirSync(TMP, { recursive: true });

const db = new Database(path.join(DATA, 'wedding.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS events(
  id TEXT PRIMARY KEY, admin_token TEXT UNIQUE NOT NULL,
  couple TEXT NOT NULL, event_date TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS media(
  id TEXT PRIMARY KEY, event_id TEXT NOT NULL, guest TEXT NOT NULL, guest_dir TEXT NOT NULL,
  type TEXT NOT NULL, file TEXT NOT NULL, thumb TEXT NOT NULL, preview TEXT,
  duration REAL, bytes INTEGER, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS media_event ON media(event_id);
`);

const codeId = customAlphabet('abcdefghjkmnpqrstuvwxyz23456789', 10);
const tokenId = customAlphabet('abcdefghjkmnpqrstuvwxyz23456789ABCDEFGHJKLMNPQRSTUVWXYZ', 24);
const mediaId = customAlphabet('abcdefghjkmnpqrstuvwxyz23456789', 12);

const run = (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd, args, { maxBuffer: 1 << 26 }, (e, out, err) => e ? reject(new Error(err || e.message)) : resolve(out)));

async function probe(file) {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type',
    '-of', 'json', file]);
  const j = JSON.parse(out);
  const hasVideo = (j.streams || []).some(s => s.codec_type === 'video');
  return { hasVideo, duration: parseFloat(j.format && j.format.duration) || 0 };
}

const slug = s => (s || 'guest').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'guest';
const baseUrl = req => PUBLIC_URL || `${req.protocol}://${req.get('host')}`;

const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const getEvent = id => db.prepare('SELECT * FROM events WHERE id=?').get(id);
const getAdmin = token => db.prepare('SELECT * FROM events WHERE admin_token=?').get(token);
const mediaUrl = (m, f) => `/files/${m.event_id}/${m.guest_dir}/${f}`;
const shape = m => ({
  id: m.id, guest: m.guest, type: m.type, duration: m.duration,
  thumb: mediaUrl(m, m.thumb), src: mediaUrl(m, m.type === 'video' ? m.preview : m.file),
  original: mediaUrl(m, m.file), created_at: m.created_at
});

// Media files are served by unguessable event code + random file ids.
app.use('/files', express.static(UP, { index: false, dotfiles: 'deny', maxAge: '1h' }));

// ---------- create wedding ----------
app.post('/api/events', (req, res) => {
  const couple = String(req.body.couple || '').trim().slice(0, 80);
  if (!couple) return res.status(400).json({ error: 'Please enter the couple’s names.' });
  const date = String(req.body.date || '').slice(0, 20);
  const id = codeId(), token = tokenId();
  db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(id, token, couple, date, Date.now());
  fs.mkdirSync(path.join(UP, id), { recursive: true });
  const b = baseUrl(req);
  res.json({ guestUrl: `${b}/g/${id}`, adminUrl: `${b}/a/${token}`, guestCode: id });
});

// ---------- guest side ----------
app.get('/api/events/:id', (req, res) => {
  const e = getEvent(req.params.id);
  if (!e) return res.status(404).json({ error: 'Event not found' });
  const n = db.prepare('SELECT COUNT(*) c FROM media WHERE event_id=?').get(e.id).c;
  res.json({ couple: e.couple, date: e.event_date, count: n, maxVideoSeconds: MAX_VIDEO_SECONDS });
});

const upload = multer({
  storage: multer.diskStorage({
    destination: TMP,
    filename: (_r, _f, cb) => cb(null, mediaId() + '.upload')
  }),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 1 }
});

// One file per request so a flaky connection only retries one file.
app.post('/api/events/:id/upload', upload.single('file'), async (req, res) => {
  const tmp = req.file && req.file.path;
  const cleanup = () => tmp && fs.promises.unlink(tmp).catch(() => {});
  try {
    const e = getEvent(req.params.id);
    if (!e) { await cleanup(); return res.status(404).json({ error: 'Event not found' }); }
    if (!req.file) return res.status(400).json({ error: 'No file received' });

    const guest = String(req.body.guest || 'Guest').trim().slice(0, 40) || 'Guest';
    const guestDir = slug(guest);
    const dir = path.join(UP, e.id, guestDir);
    fs.mkdirSync(dir, { recursive: true });

    const id = mediaId();
    const mime = req.file.mimetype || '';
    const isVideo = mime.startsWith('video/');
    const isImage = mime.startsWith('image/');
    if (!isVideo && !isImage) { await cleanup(); return res.status(415).json({ error: 'Only photos and videos are allowed.' }); }

    let row;
    if (isVideo) {
      let info;
      try { info = await probe(tmp); } catch { info = null; }
      if (!info || !info.hasVideo) { await cleanup(); return res.status(415).json({ error: 'That video file could not be read.' }); }
      if (info.duration > MAX_VIDEO_SECONDS + 0.5) {
        await cleanup();
        return res.status(413).json({ error: `Videos can be at most ${MAX_VIDEO_SECONDS} seconds (this one is ${Math.round(info.duration)}s). Please trim it and try again.` });
      }
      const ext = (path.extname(req.file.originalname || '').toLowerCase().replace(/[^.a-z0-9]/g, '')) || '.mp4';
      const file = `${id}${ext}`, thumb = `${id}.thumb.jpg`, preview = `${id}.web.mp4`;
      await fs.promises.rename(tmp, path.join(dir, file));
      await run('ffmpeg', ['-y', '-v', 'error', '-ss', String(Math.min(0.5, info.duration / 2)), '-i', path.join(dir, file),
        '-frames:v', '1', '-vf', 'scale=480:-2', path.join(dir, thumb)]);
      await run('ffmpeg', ['-y', '-v', 'error', '-i', path.join(dir, file), '-t', String(MAX_VIDEO_SECONDS),
        '-vf', 'scale=-2:720:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264',
        '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
        path.join(dir, preview)]);
      row = { type: 'video', file, thumb, preview, duration: info.duration };
    } else {
      const file = `${id}.jpg`, thumb = `${id}.thumb.jpg`;
      try {
        await sharp(tmp).rotate().resize({ width: 3000, height: 3000, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 88 }).toFile(path.join(dir, file));
      } catch {
        // e.g. HEIC without libheif in sharp: let ffmpeg try
        try { await run('ffmpeg', ['-y', '-v', 'error', '-i', tmp, '-frames:v', '1', path.join(dir, file)]); }
        catch { await cleanup(); return res.status(415).json({ error: 'That photo format is not supported.' }); }
      }
      await sharp(path.join(dir, file)).resize({ width: 480, height: 480, fit: 'inside' }).jpeg({ quality: 76 }).toFile(path.join(dir, thumb));
      await cleanup();
      row = { type: 'photo', file, thumb, preview: null, duration: null };
    }
    const bytes = fs.statSync(path.join(dir, row.file)).size;
    db.prepare('INSERT INTO media VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, e.id, guest, guestDir, row.type, row.file, row.thumb, row.preview, row.duration, bytes, Date.now());
    res.json(shape(db.prepare('SELECT * FROM media WHERE id=?').get(id)));
  } catch (err) {
    await cleanup();
    console.error('upload failed', err.message);
    res.status(500).json({ error: 'Upload failed. Please try again.' });
  }
});

app.use((err, _req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `File is too large (max ${MAX_FILE_MB} MB).` });
  next(err);
});

app.get('/api/qr', async (req, res) => {
  const url = String(req.query.url || '');
  if (!/^https?:\/\//.test(url) || url.length > 300) return res.status(400).end();
  res.type('png').send(await QRCode.toBuffer(url, { width: 600, margin: 2, color: { dark: '#3b2f2a', light: '#ffffff' } }));
});

// ---------- couple (admin) side ----------
const admin = (req, res, next) => {
  const e = getAdmin(req.params.token);
  if (!e) return res.status(404).json({ error: 'Not found' });
  req.event = e; next();
};

app.get('/api/admin/:token', admin, (req, res) => {
  const e = req.event;
  const rows = db.prepare('SELECT * FROM media WHERE event_id=? ORDER BY created_at').all(e.id);
  const gen = ['collage.jpg', 'highlight.mp4'].filter(f => fs.existsSync(path.join(UP, e.id, '_generated', f)));
  res.json({
    couple: e.couple, date: e.event_date, guestUrl: `${baseUrl(req)}/g/${e.id}`,
    stats: {
      photos: rows.filter(r => r.type === 'photo').length,
      videos: rows.filter(r => r.type === 'video').length,
      guests: new Set(rows.map(r => r.guest_dir)).size
    },
    media: rows.map(shape),
    generated: gen.map(f => ({ name: f, url: `/api/admin/${e.admin_token}/generated/${f}`, version: fs.statSync(path.join(UP, e.id, '_generated', f)).mtimeMs })),
    jobs: jobs[e.id] || {}
  });
});

app.delete('/api/admin/:token/media/:id', admin, (req, res) => {
  const m = db.prepare('SELECT * FROM media WHERE id=? AND event_id=?').get(req.params.id, req.event.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  for (const f of [m.file, m.thumb, m.preview]) if (f) fs.promises.unlink(path.join(UP, m.event_id, m.guest_dir, f)).catch(() => {});
  db.prepare('DELETE FROM media WHERE id=?').run(m.id);
  res.json({ ok: true });
});

app.get('/api/admin/:token/generated/:name', admin, (req, res) => {
  const name = req.params.name;
  if (!['collage.jpg', 'highlight.mp4'].includes(name)) return res.status(404).end();
  const f = path.join(UP, req.event.id, '_generated', name);
  if (!fs.existsSync(f)) return res.status(404).end();
  if (req.query.download) res.attachment(`${slug(req.event.couple)}-${name}`);
  res.sendFile(f);
});

app.get('/api/admin/:token/download.zip', admin, (req, res) => {
  const e = req.event;
  res.attachment(`${slug(e.couple)}-wedding-memories.zip`);
  const zip = new archiver.ZipArchive({ store: true }); // media is already compressed
  zip.on('error', err => { console.error(err); res.end(); });
  zip.pipe(res);
  const rows = db.prepare('SELECT * FROM media WHERE event_id=? ORDER BY created_at').all(e.id);
  for (const m of rows) zip.file(path.join(UP, e.id, m.guest_dir, m.file), { name: `${m.guest_dir}/${m.file}` });
  zip.finalize();
});

// ---------- generation jobs ----------
const jobs = {}; // eventId -> { collage: {status,...}, highlight: {...} }
const setJob = (id, kind, patch) => { jobs[id] = jobs[id] || {}; jobs[id][kind] = { ...(jobs[id][kind] || {}), ...patch }; };

const selection = (e, type, limit) => {
  const rows = db.prepare('SELECT * FROM media WHERE event_id=? ORDER BY created_at').all(e.id)
    .filter(r => !type || r.type === type);
  return rows.map(r => ({ ...r, path: path.join(UP, e.id, r.guest_dir, r.file), thumbPath: path.join(UP, e.id, r.guest_dir, r.thumb) }));
};

app.post('/api/admin/:token/collage', admin, async (req, res) => {
  const e = req.event;
  if (jobs[e.id] && jobs[e.id].collage && jobs[e.id].collage.status === 'running') return res.status(409).json({ error: 'Already running' });
  const items = selection(e, null).map(r => ({ path: r.type === 'photo' ? r.path : r.thumbPath }));
  if (items.length < 2) return res.status(400).json({ error: 'Need at least 2 photos or videos to make a collage.' });
  const max = Math.min(Math.max(parseInt(req.body.max) || 24, 4), 60);
  setJob(e.id, 'collage', { status: 'running', error: null });
  res.json({ started: true });
  try {
    const out = path.join(UP, e.id, '_generated');
    fs.mkdirSync(out, { recursive: true });
    await buildCollage({ items, max, title: e.couple, subtitle: e.event_date, out: path.join(out, 'collage.jpg') });
    setJob(e.id, 'collage', { status: 'done' });
  } catch (err) { console.error(err); setJob(e.id, 'collage', { status: 'error', error: err.message.slice(0, 200) }); }
});

app.post('/api/admin/:token/highlight', admin, async (req, res) => {
  const e = req.event;
  if (jobs[e.id] && jobs[e.id].highlight && jobs[e.id].highlight.status === 'running') return res.status(409).json({ error: 'Already running' });
  const items = selection(e, null).map(r => ({ type: r.type, path: r.path, duration: r.duration, guest: r.guest }));
  if (items.length < 2) return res.status(400).json({ error: 'Need at least 2 photos or videos to make a video.' });
  const clipSeconds = Math.min(Math.max(parseFloat(req.body.clipSeconds) || 5, 2), MAX_VIDEO_SECONDS);
  const maxItems = Math.min(Math.max(parseInt(req.body.maxItems) || 20, 3), 60);
  setJob(e.id, 'highlight', { status: 'running', error: null });
  res.json({ started: true });
  try {
    const out = path.join(UP, e.id, '_generated');
    fs.mkdirSync(out, { recursive: true });
    await buildHighlight({
      items, clipSeconds, maxItems, title: e.couple, subtitle: e.event_date,
      out: path.join(out, 'highlight.mp4'), work: path.join(TMP, 'hl-' + mediaId())
    });
    setJob(e.id, 'highlight', { status: 'done' });
  } catch (err) { console.error(err); setJob(e.id, 'highlight', { status: 'error', error: err.message.slice(0, 200) }); }
});

// ---------- pages ----------
app.get('/g/:id', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'guest.html')));
app.get('/a/:token', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

if (require.main === module) app.listen(PORT, () => console.log(`Wedding Moments on :${PORT}`));
module.exports = { app, MAX_VIDEO_SECONDS };
